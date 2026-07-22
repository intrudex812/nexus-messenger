const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api').default || require('node-telegram-bot-api'); // Подключаем библиотеку бота

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 50 * 1024 * 1024 });

app.use(express.static(__dirname + '/public'));

const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const dbPath = './database.json';

let registeredUsers = {}; 
let chatHistory = {}; 
const activeUsers = {}; 
const activeChats = {}; 

// ==========================================
// TELEGRAM БОТ ЛОГИКА
// ==========================================
const token = '8826410627:AAFQmM8yUxthNwhbf_poRTc78AODC0k9TZ4';
const bot = new TelegramBot(token, {polling: true});

let pendingVerifications = {}; // Сохраняем связи: ID чата в TG -> секретный код
const activeTgRequests = {};   // Сохраняем связи: socket.id клиента -> секретный код

// Обработка перехода по персональной ссылке: /start КОД
bot.onText(/\/start (.+)/, (msg, match) => {
    const chatId = msg.chat.id;
    const code = match[1];
    pendingVerifications[chatId] = code;

    bot.sendMessage(chatId, '🔒 Привет! Чтобы подтвердить аккаунт Nexus, нажми на кнопку ниже и поделись своим номером телефона.', {
        reply_markup: {
            keyboard: [[{ text: '📱 Отправить мой номер', request_contact: true }]],
            one_time_keyboard: true,
            resize_keyboard: true
        }
    });
});

// Если просто написали /start без кода
bot.onText(/\/start$/, (msg) => {
    bot.sendMessage(msg.chat.id, 'Привет! Этот бот используется только для верификации. Перейди в приложение Nexus Messenger, нажми "Подтвердить номер" и перейди по выданной ссылке.');
});

// Обработка получения контакта
bot.on('contact', (msg) => {
    const chatId = msg.chat.id;
    const contact = msg.contact;
    const code = pendingVerifications[chatId];

    if (code && contact.phone_number) {
        // Ищем, какому пользователю на сайте принадлежит этот код
        const socketId = Object.keys(activeTgRequests).find(key => activeTgRequests[key] === code);
        
        if (socketId) {
            const username = activeUsers[socketId];
            if (username && registeredUsers[username]) {
                // Сохраняем номер в базу
                registeredUsers[username].phone = contact.phone_number;
                saveDatabase();
                
                // Мгновенно отправляем сигнал в браузер пользователя
                io.to(socketId).emit('tg verified', contact.phone_number);
                
                bot.sendMessage(chatId, `✅ Успешно! Твой номер (+${contact.phone_number}) привязан к аккаунту @${username}. Можешь возвращаться в Nexus!`, {
                    reply_markup: { remove_keyboard: true }
                });
            }
        } else {
            bot.sendMessage(chatId, '❌ Сессия устарела или код неверен. Открой настройки в Nexus и запроси новую ссылку.', {
                reply_markup: { remove_keyboard: true }
            });
        }
        delete pendingVerifications[chatId];
    } else {
        bot.sendMessage(chatId, 'Пожалуйста, используй кнопку "📱 Отправить мой номер" внизу экрана.');
    }
});
// ==========================================


if (fs.existsSync(dbPath)) {
    const rawData = fs.readFileSync(dbPath, 'utf8');
    const parsedData = JSON.parse(rawData);
    registeredUsers = parsedData.registeredUsers || {};
    chatHistory = parsedData.chatHistory || {};
    console.log('✅ База данных успешно загружена!');
} else {
    console.log('⚠️ Файл базы данных не найден. Будет создан новый.');
}

function saveDatabase() {
    fs.writeFileSync(dbPath, JSON.stringify({ registeredUsers, chatHistory }, null, 2), 'utf8');
}

function getUserInfoFor(targetUser, askingUser) {
    if (!registeredUsers[targetUser]) return null;
    let unreadCount = 0;
    if (askingUser && registeredUsers[askingUser].unread && registeredUsers[askingUser].unread[targetUser]) {
        unreadCount = registeredUsers[askingUser].unread[targetUser];
    }
    return {
        username: targetUser,
        displayName: registeredUsers[targetUser].displayName || targetUser,
        isOnline: Object.values(activeUsers).includes(targetUser),
        avatar: registeredUsers[targetUser].avatar || null,
        unread: unreadCount
    };
}

function sendListsToUser(socketId, username) {
    if (!registeredUsers[username]) return;
    const chats = (registeredUsers[username].activeChats || []).map(u => getUserInfoFor(u, username)).filter(Boolean);
    const contacts = (registeredUsers[username].contacts || []).map(u => getUserInfoFor(u, username)).filter(Boolean);
    io.to(socketId).emit('update lists', { chats, contacts });
}

function broadcastOnlineStatus() {
    io.emit('online users', Object.values(activeUsers));
}

function getChatKey(user1, user2) {
    return [user1, user2].sort().join('_');
}

io.on('connection', (socket) => {
    
    // Выдача секретного кода для Telegram по запросу из браузера
    socket.on('request tg auth', () => {
        const code = Math.random().toString(36).substring(2, 10).toUpperCase();
        activeTgRequests[socket.id] = code;
        socket.emit('tg code', code);
    });

    socket.on('register', (data) => {
        const { displayName, username, password } = data;
        const cleanUsername = username.replace('@', '').toLowerCase();
        
        if (registeredUsers[cleanUsername]) {
            socket.emit('auth error', 'Этот @username уже занят');
        } else {
            registeredUsers[cleanUsername] = { 
                password: password, 
                displayName: displayName || cleanUsername,
                bio: '', contacts: [], activeChats: [], avatar: null, unread: {}, phone: null 
            };
            saveDatabase();
            socket.emit('auth success', { username: cleanUsername, msg: 'Регистрация успешна!' });
        }
    });

    socket.on('login', (data) => {
        const { username, password } = data;
        const cleanUsername = username.replace('@', '').toLowerCase();
        
        if (registeredUsers[cleanUsername] && registeredUsers[cleanUsername].password === password) {
            activeUsers[socket.id] = cleanUsername;
            socket.emit('login success', cleanUsername);
            sendListsToUser(socket.id, cleanUsername);
            broadcastOnlineStatus(); 
        } else {
            socket.emit('auth error', 'Неверный логин или пароль');
        }
    });

    socket.on('set active chat', (targetUsername) => {
        const myUsername = activeUsers[socket.id];
        activeChats[socket.id] = targetUsername;
        
        if (myUsername && targetUsername && registeredUsers[myUsername]) {
            if (!registeredUsers[myUsername].unread) registeredUsers[myUsername].unread = {};
            registeredUsers[myUsername].unread[targetUsername] = 0;
            saveDatabase();
            sendListsToUser(socket.id, myUsername);
        }
    });

    socket.on('search users', (query) => {
        if (!query) return;
        const lowerQuery = query.toLowerCase().replace('@', '');
        const myUsername = activeUsers[socket.id];
        const results = Object.keys(registeredUsers)
            .filter(u => (u.includes(lowerQuery) || registeredUsers[u].displayName.toLowerCase().includes(lowerQuery)) && u !== myUsername)
            .map(u => getUserInfoFor(u, myUsername));
        socket.emit('search results', results);
    });

    socket.on('get lists', () => {
        const myUsername = activeUsers[socket.id];
        if (myUsername) sendListsToUser(socket.id, myUsername);
    });

    socket.on('get profile', (reqData) => {
        const targetUsername = typeof reqData === 'object' ? reqData.target : reqData;
        const isSilent = typeof reqData === 'object' ? reqData.silent : false;

        if (registeredUsers[targetUsername]) {
            socket.emit('profile data', {
                username: targetUsername,
                displayName: registeredUsers[targetUsername].displayName,
                bio: registeredUsers[targetUsername].bio,
                avatar: registeredUsers[targetUsername].avatar || null,
                phone: registeredUsers[targetUsername].phone || null, // Отправляем телефон на клиент
                isOnline: Object.values(activeUsers).includes(targetUsername),
                isMe: targetUsername === activeUsers[socket.id],
                silent: isSilent
            });
        }
    });

    socket.on('add contact', (contactName) => {
        const myUsername = activeUsers[socket.id];
        if (myUsername && registeredUsers[myUsername] && registeredUsers[contactName]) {
            if (!registeredUsers[myUsername].contacts) registeredUsers[myUsername].contacts = [];
            if (!registeredUsers[myUsername].contacts.includes(contactName)) {
                registeredUsers[myUsername].contacts.push(contactName);
                saveDatabase();
                sendListsToUser(socket.id, myUsername);
            }
        }
    });

    socket.on('update profile', (data) => {
        const myUsername = activeUsers[socket.id];
        if (myUsername && registeredUsers[myUsername]) {
            registeredUsers[myUsername].displayName = data.displayName;
            registeredUsers[myUsername].bio = data.bio;
            saveDatabase();
            sendListsToUser(socket.id, myUsername); 
        }
    });

    socket.on('update avatar', (data) => {
        const myUsername = activeUsers[socket.id];
        if (myUsername && registeredUsers[myUsername] && data.fileData) {
            const fileName = 'avatar_' + myUsername + '_' + Date.now() + data.extension;
            const filePath = path.join(uploadsDir, fileName);
            const base64Data = data.fileData.split(',')[1] || data.fileData;
            fs.writeFileSync(filePath, base64Data, 'base64');
            
            const avatarUrl = '/uploads/' + fileName;
            registeredUsers[myUsername].avatar = avatarUrl;
            saveDatabase();
            
            socket.emit('avatar updated', avatarUrl);
            sendListsToUser(socket.id, myUsername);
        }
    });

    socket.on('get history', (otherUsername) => {
        const myUsername = activeUsers[socket.id];
        if (myUsername && otherUsername) {
            const chatKey = getChatKey(myUsername, otherUsername);
            socket.emit('chat history', { history: chatHistory[chatKey] || [], chatWith: otherUsername });
        }
    });

    socket.on('add reaction', (data) => {
        const { toUsername, messageId, emoji } = data;
        const myUsername = activeUsers[socket.id];
        if (!myUsername || !toUsername) return;

        const chatKey = getChatKey(myUsername, toUsername);
        if (chatHistory[chatKey]) {
            const msg = chatHistory[chatKey].find(m => m.id === messageId);
            if (msg) {
                if (!msg.reactions) msg.reactions = {};
                const currentReaction = Object.keys(msg.reactions).find(k => msg.reactions[k].includes(myUsername));
                if (currentReaction) {
                    msg.reactions[currentReaction] = msg.reactions[currentReaction].filter(u => u !== myUsername);
                    if (msg.reactions[currentReaction].length === 0) delete msg.reactions[currentReaction];
                }
                
                if (currentReaction !== emoji) {
                    if (!msg.reactions[emoji]) msg.reactions[emoji] = [];
                    msg.reactions[emoji].push(myUsername);
                }
                saveDatabase();
                
                const toSocketId = Object.keys(activeUsers).find(id => activeUsers[id] === toUsername);
                if (toSocketId) io.to(toSocketId).emit('chat history', { history: chatHistory[chatKey], chatWith: myUsername });
                socket.emit('chat history', { history: chatHistory[chatKey], chatWith: toUsername });
            }
        }
    });

    socket.on('private message', (data) => {
        const { toUsername, text, type, fileData, extension } = data;
        const senderUsername = activeUsers[socket.id];
        
        if (senderUsername && toUsername && registeredUsers[toUsername]) {
            const chatKey = getChatKey(senderUsername, toUsername);
            if (!chatHistory[chatKey]) chatHistory[chatKey] = [];
            
            if (!registeredUsers[senderUsername].activeChats) registeredUsers[senderUsername].activeChats = [];
            if (!registeredUsers[toUsername].activeChats) registeredUsers[toUsername].activeChats = [];
            
            let listsChanged = false;
            if (!registeredUsers[senderUsername].activeChats.includes(toUsername)) {
                registeredUsers[senderUsername].activeChats.push(toUsername);
                listsChanged = true;
            }
            if (!registeredUsers[toUsername].activeChats.includes(senderUsername)) {
                registeredUsers[toUsername].activeChats.push(senderUsername);
                listsChanged = true;
            }

            const toSocketId = Object.keys(activeUsers).find(id => activeUsers[id] === toUsername);
            if (!toSocketId || activeChats[toSocketId] !== senderUsername) {
                if (!registeredUsers[toUsername].unread) registeredUsers[toUsername].unread = {};
                registeredUsers[toUsername].unread[senderUsername] = (registeredUsers[toUsername].unread[senderUsername] || 0) + 1;
                listsChanged = true;
            }

            let msgObj = { 
                id: Date.now() + '_' + Math.random().toString(36).substr(2, 9),
                from: senderUsername, 
                text: text, 
                type: type || 'text',
                avatar: registeredUsers[senderUsername].avatar || null,
                reactions: {}
            };

            if (type === 'image' && fileData) {
                const fileName = Date.now() + '_' + Math.floor(Math.random()*1000) + (extension || '.png');
                const filePath = path.join(uploadsDir, fileName);
                fs.writeFileSync(filePath, fileData.split(',')[1] || fileData, 'base64');
                msgObj.text = '/uploads/' + fileName;
            }

            chatHistory[chatKey].push(msgObj);
            saveDatabase();

            if (toSocketId) {
                socket.to(toSocketId).emit('private message', msgObj);
                if (listsChanged) sendListsToUser(toSocketId, toUsername); 
            }
            
            socket.emit('private message', { ...msgObj, from: 'Вы', to: toUsername }); 
            if (listsChanged) sendListsToUser(socket.id, senderUsername);
        }
    });

    socket.on('disconnect', () => {
        delete activeUsers[socket.id];
        delete activeChats[socket.id];
        delete activeTgRequests[socket.id]; // Удаляем запрос на верификацию, если вышел
        broadcastOnlineStatus();
    });
});

server.listen(3000, () => {
    console.log('Сервер запущен на порту 3000. Telegram Бот активен!');
});