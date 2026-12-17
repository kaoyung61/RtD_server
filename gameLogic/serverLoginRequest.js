import { randomBytes, scryptSync, timingSafeEqual, randomUUID } from "node:crypto";
import { sendToSocket, sendToPlayer } from "../serverNetwork.js";
import { deleteDatabaseObject, insertDatabaseObject, writeDatabaseObject, writeDatabaseValue } from "../serverDatabase.js";
import { registerPlayer, getPlayerId} from "../serverNetwork.js";
import { playersDB, roomsDB, mapsDB, playerSockets, activeBattles, publicBattleState } from "../serverMemory.js";
import { readMemoryValue } from "../serverMemory.js";
import { setupTargetsForRoom } from "./serverGameSetupUtils.js";
import { logRoom, roomActorName } from "../roomLogger.js";



export async function client_loginOnServer(socket, data) {
    //console.log("CR_loginClient start");
    if (!data || typeof data.login !== "string" || typeof data.password !== "string") {
        sendToSocket(socket, { command: "errLogin", type: "login" });
        return false;
    }
    const normalizedLogin = data.login.trim().toLowerCase();
    let player = [...playersDB.values()].find(item => String(item.login ?? "").trim().toLowerCase() === normalizedLogin);
    //console.log("CR_loginClient: player:", player);
    if (player && verifyPassword(data.password, player.password)) {
        sendToSocket(socket, { command: "token", token: player.token, playerID: Number(player.id) });
        //registerPlayer(socket, Number(player.id));
        //sendLobby(socket, player.token);
    } else {
        sendToSocket(socket, { command: "errLogin", type: "login" });
    };
    //console.log("CR_loginClient end");

}

export async function client_authoriseOnServer(socket, data) {
    //console.log("client_authoriseOnServer start");
    const playerID = readMemoryValue(playersDB, "token", data.token, "id");

    if (!playerID) {
        sendToSocket(socket, { command: "errAuth", text: "Authorisation failed" });
        console.log("[AUTH] Authorisation failed");
        return false;
    }

    const sessionRole = data?.sessionRole === "secondary" ? "secondary" : "primary";
    if (!registerPlayer(socket, Number(playerID), sessionRole)) return false;
    sendToSocket(socket, { command: "auth", success: true,playerID: playerID });
    sendPendingRoomInvitations(Number(playerID));
    //console.log("Authorisation successful");
    return true;
}


export async function client_newRegistration(socket, data) {
    const login = typeof data?.login === "string" ? data.login.trim().toLowerCase() : "";
    const name = typeof data?.name === "string" ? data.name.trim() : "";
    const password = typeof data?.password === "string" ? data.password : "";

    if (!/^[a-z0-9._-]{3,32}$/.test(login)) {
        sendToSocket(socket, { command: "errRegistration", text: "Логин: от 3 до 32 символов, латинские буквы, цифры, точка, дефис или подчёркивание." });
        return false;
    }
    if (!name || name.length > 40) {
        sendToSocket(socket, { command: "errRegistration", text: "Укажите имя длиной не более 40 символов." });
        return false;
    }
    if (password.length < 8 || password.length > 128) {
        sendToSocket(socket, { command: "errRegistration", text: "Пароль должен содержать от 8 до 128 символов." });
        return false;
    }
    if ([...playersDB.values()].some(player => String(player.login ?? "").trim().toLowerCase() === login)) {
        sendToSocket(socket, { command: "errRegistration", text: "Этот логин уже занят." });
        return false;
    }

    const player = {
        login,
        name,
        password: hashPassword(password),
        token: randomUUID(),
        rooms: []
    };
    let inserted;
    try {
        inserted = await insertDatabaseObject("players", player);
    } catch (error) {
        // Keep registration failures visible in the server logs without exposing
        // database details to an unauthenticated client.
        console.error("[REGISTRATION] Account insert failed:", error?.message ?? error);
        sendToSocket(socket, { command: "errRegistration", text: "Не удалось создать аккаунт. Проверьте соединение и попробуйте ещё раз." });
        return false;
    }
    if (inserted?.databaseError === "duplicate") {
        sendToSocket(socket, { command: "errRegistration", text: "Этот логин уже занят." });
        return false;
    }
    if (!inserted) {
        sendToSocket(socket, { command: "errRegistration", text: "Не удалось создать аккаунт. Проверьте соединение и попробуйте ещё раз." });
        return false;
    }

    playersDB.set(inserted.id, inserted);
    sendToSocket(socket, { command: "registrationSuccess", text: "Аккаунт создан. Теперь войдите с новым логином и паролем." });
    return true;
}

function hashPassword(password) {
    const salt = randomBytes(16).toString("base64url");
    const hash = scryptSync(password, salt, 64).toString("base64url");
    return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, storedPassword) {
    if (typeof storedPassword !== "string") return false;
    if (!storedPassword.startsWith("scrypt$")) return storedPassword === password;
    const [, salt, encodedHash] = storedPassword.split("$");
    if (!salt || !encodedHash) return false;
    try {
        const expected = Buffer.from(encodedHash, "base64url");
        const actual = scryptSync(password, salt, expected.length);
        return expected.length > 0 && timingSafeEqual(actual, expected);
    } catch {
        return false;
    }
}

export async function client_connectRoom(socket, request) {
    //console.log("client_connectRoom start");
    let playerID = getPlayerId(socket);
    let playerRoomsID = readMemoryValue(playersDB, "id", playerID, "rooms");
    let roomID = Number(request.data.roomID);
    //console.log("Player _" + playerID + "_ connecting to room _" + roomID + "_");
    //console.log("Available rooms for player _" + playerID + "_ : _", playerRoomsID+ "_");
    if (Array.isArray(playerRoomsID) && playerRoomsID.map(Number).includes(roomID)) {
        let room = {
            id: roomID,
            name: readMemoryValue(roomsDB, "id", roomID, "name"),
            map: readMemoryValue(roomsDB, "id", roomID, "map"),
            adminPlayerID: readMemoryValue(roomsDB, "id", roomID, "adminPlayerID")
        };
        sendToPlayer(playerID, { command: "RoomConnection", room: room, playerID: Number(playerID) });
        //sendRoomState(playerID, roomID);
        logRoom(room.id, "PLAYER_CONNECTED", { playerID: Number(playerID), player: roomActorName(roomsDB.get(Number(room.id)), playerID) });

    } else {
        sendToPlayer(playerID, { command: "errRoomConnection", text: "Player is not allowed to connect to this room" });
        logRoom(roomID, "PLAYER_CONNECTION_REJECTED", { playerID: Number(playerID) });
    }
    //console.log("client_connectRoom end");
}


export async function client_requestLobby(socket, request) {
    //console.log("client_requestLobby start");
    let playerID = getPlayerId(socket);
    sendLobby(playerID);
    //console.log("client_requestLobby end");
}

const roomMembershipLocks = new Set();
const playerColors = ["#c83c35", "#2450d8", "#c4c51c", "#b77a25", "#8a55b4", "#d14f8c", "#279b9b", "#717a83"];
let roomUpdateSequence = 0;

function roomSummary(room) {
    return {
        id: Number(room.id), name: room.name, map: room.map,
        playersCount: roomMembersForRoom(room).length,
        maxPlayers: Number(room.maxPlayers) || 4,
        hasPassword: Boolean(room.passwordHash),
        adminPlayerID: Number(room.adminPlayerID)
    };
}

export function publicNextGameConfig(config) {
    if (!config) return null;
    return { name: config.name, map: config.map, maxPlayers: Number(config.maxPlayers) || 4,
        hasPassword: Boolean(config.passwordHash), gameSettings: config.gameSettings };
}

function makeRoomPlayer(player, existingPlayers = []) {
    const usedColors = new Set(existingPlayers.map(item => item.color));
    return {
        id: Number(player.id), name: player.name || player.login,
        color: playerColors.find(color => !usedColors.has(color)) ?? playerColors[existingPlayers.length % playerColors.length],
        life: 3, boss: { pos: null, active: true }, generals: [], prisoners: [],
        balance: { playerMoney: 1000, playerMoneyNextMove: 0 }, gloryPoints: 0
    };
}

export function roomMembersForRoom(room) {
    const known = [...(room.roomMembers ?? []), ...(room.playersState ?? [])];
    const byID = new Map(known.map(member => [Number(member.id), member]));
    const configuredIDs = room.gameSettings?.nextGameConfig?.gameSettings?.roomPlayerOrder
        ?? room.gameSettings?.roomPlayerOrder ?? room.gameSettings?.playerOrder ?? [];
    for (const id of configuredIDs) {
        const playerID = Number(id);
        if (byID.has(playerID)) continue;
        const account = playersDB.get(playerID);
        if (account) byID.set(playerID, makeRoomPlayer(account, [...byID.values()]));
    }
    return [...byID.values()];
}

function sendRoomActionError(socket, text) {
    sendToSocket(socket, { command: "roomActionError", text });
}

export function client_requestMapsList(socket) {
    const playerID = Number(getPlayerId(socket));
    if (!playerID || !playersDB.has(playerID)) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы просмотреть карты.");
    const maps = [...mapsDB.values()]
        .filter(map => map?.name != null)
        .sort((a, b) => String(a.name).localeCompare(String(b.name), "ru"))
        .map(map => ({ id: map.id, name: map.name }));
    sendToSocket(socket, { command: "availableMaps", maps });
}

export async function client_searchRooms(socket, data = {}) {
    const playerID = Number(getPlayerId(socket));
    if (!playerID) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы искать комнаты.");
    const query = String(data.query ?? "").trim().toLowerCase();
    if (!query) return sendRoomActionError(socket, "Введите номер или название комнаты.");
    const rooms = [...roomsDB.values()]
        .filter(room => {
            const isMember = roomMembersForRoom(room).some(player => Number(player.id) === playerID);
            const isMatch = String(room.id) === query || String(room.name ?? "").toLowerCase().includes(query);
            const waitingForPlayers = room.gameState?.activePhase === "lobby";
            return isMatch && (isMember || waitingForPlayers);
        })
        .map(roomSummary)
        .slice(0, 20);
    sendToSocket(socket, { command: "roomSearchResults", rooms, query });
}

export async function client_createRoom(socket, data = {}) {
    const playerID = Number(getPlayerId(socket));
    const player = playersDB.get(playerID);
    if (!player) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы создать комнату.");
    const name = typeof data.name === "string" ? data.name.trim() : "";
    const maxPlayers = Number(data.maxPlayers);
    const password = typeof data.password === "string" ? data.password : "";
    if (name.length < 3 || name.length > 40) return sendRoomActionError(socket, "Название комнаты должно содержать от 3 до 40 символов.");
    if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 8) return sendRoomActionError(socket, "Количество игроков должно быть от 2 до 8.");
    if (password.length > 128) return sendRoomActionError(socket, "Пароль комнаты не может быть длиннее 128 символов.");
    const mapID = data.mapID;
    const map = [...mapsDB.values()].find(item => String(item.id) === String(mapID));
    if (!map) return sendRoomActionError(socket, "Выберите существующую карту.");

    const roomPlayer = makeRoomPlayer(player);
    const gameSettings = {
        prices: { banditsPrice: -20, generalsPrice: -40, monopolyPrice: 100, territoriesPrice: 50 },
        phaseOrder: ["balance", "move", "attack", "police", "hire"],
        policeRaid: 4, policeRaidMode: "auto", playerOrder: [playerID], playingPlayerIDs: [playerID], playerOrderMode: "manual",
        initialBandits: 20, startingMoney: 1000, startingTerritoryMode: "random",
        policeDepartments: 3, policeDepartmentsMode: "auto", policeBandits: 15,
        policeDepartmentCaptureRule: "none",
        policeDefeatLimit: 8, policeDefeatLimitMode: "auto", gloryToWin: 10, questHandSize: 3
    };
    const newRoom = await insertDatabaseObject("rooms", {
        name, map: map.name, maxPlayers,
        passwordHash: password ? hashPassword(password) : null,
        adminPlayerID: playerID,
        gameState: { activePhase: "lobby", activePlayer: 1, policeLevel: 0, turnNumber: 1 },
        gameSettings,
        playersState: [roomPlayer], territoriesState: [], activeTurn: { playerID, hire: [], move: [], attack: [], balance: [] }
    });
    if (!newRoom) return sendRoomActionError(socket, "Не удалось создать комнату. Проверьте соединение и попробуйте ещё раз.");

    const playerRooms = [...new Set([...(player.rooms ?? []).map(Number), Number(newRoom.id)])];
    const playerSaved = await writeDatabaseValue("players", "id", playerID, "rooms", playerRooms);
    if (!playerSaved) {
        await deleteDatabaseObject("rooms", "id", newRoom.id);
        return sendRoomActionError(socket, "Комната создана, но не удалось добавить вас в неё. Попробуйте ещё раз.");
    }
    player.rooms = playerRooms;
    roomsDB.set(Number(newRoom.id), newRoom);
    sendToSocket(socket, { command: "RoomConnection", room: roomSummary(newRoom), playerID });
}

const CONFIGURABLE_PHASES = ["balance", "move", "attack", "police", "hire"];
const ROOM_SETTING_LIMITS = {
    initialBandits: [1, 500], startingMoney: [0, 100000000], policeBandits: [1, 500],
    policeDepartments: [0, 200], policeRaid: [1, 1000], policeDefeatLimit: [1, 1000],
    gloryToWin: [1, 1000], questHandSize: [1, 10], policeStationGlory: [0, 1000], policeDepartmentGlory: [0, 1000]
};
const POLICE_DEPARTMENT_CAPTURE_RULES = new Set(["none", "random_territory", "same_district_other_territory", "replace_on_territory"]);
const ROOM_SETTING_LABELS = {
    initialBandits: "стартовые бандиты", startingMoney: "стартовые деньги", policeBandits: "бандиты полиции",
    policeDepartments: "число полицейских департаментов", policeRaid: "порог полицейского рейда",
    policeDefeatLimit: "порог поражения от полиции", gloryToWin: "порог славы для победы", questHandSize: "размер руки квестов",
    policeStationGlory: "слава за уничтожение полицейского участка", policeDepartmentGlory: "слава за уничтожение полицейского департамента"
};

function normalizedRoomSettings(input, existing, players) {
    const settings = { ...existing };
    const phaseOrder = input.phaseOrder;
    if (!Array.isArray(phaseOrder) || phaseOrder.length !== CONFIGURABLE_PHASES.length
        || new Set(phaseOrder).size !== CONFIGURABLE_PHASES.length
        || CONFIGURABLE_PHASES.some(phase => !phaseOrder.includes(phase))) {
        throw new Error("Укажите каждую фазу ровно один раз.");
    }
    const playerOrder = (input.roomPlayerOrder ?? players.map(player => Number(player.id))).map(Number);
    const playerIDs = players.map(player => Number(player.id));
    if (playerOrder.length !== playerIDs.length || new Set(playerOrder).size !== playerIDs.length
        || playerIDs.some(id => !playerOrder.includes(id))) {
        throw new Error("Порядок игроков должен содержать всех игроков комнаты ровно один раз.");
    }
    const playingPlayerIDs = new Set((input.playingPlayerIDs ?? existing.playingPlayerIDs ?? playerIDs).map(Number));
    if ([...playingPlayerIDs].some(id => !playerIDs.includes(id))) throw new Error("Список играющих содержит неизвестного участника.");
    if (playingPlayerIDs.size < 2) throw new Error("Для игры нужно выбрать минимум двух игроков.");
    settings.phaseOrder = [...phaseOrder];
    settings.roomPlayerOrder = [...playerOrder];
    settings.playerOrder = playerOrder.filter(id => playingPlayerIDs.has(id));
    settings.playingPlayerIDs = playerOrder.filter(id => playingPlayerIDs.has(id));
    const colorByPlayer = new Map((input.playerColors ?? []).map(item => [Number(item.playerID), String(item.color)]));
    for (const player of players) {
        const color = colorByPlayer.get(Number(player.id));
        if (color && /^#[0-9a-f]{6}$/i.test(color)) player.color = color;
    }
    settings.playerOrderMode = input.playerOrderMode === "random" ? "random" : "manual";
    settings.startingTerritoryMode = input.startingTerritoryMode === "playerChoice" ? "playerChoice" : "random";
    for (const [key, [min, max]] of Object.entries(ROOM_SETTING_LIMITS)) {
        const value = Number(input[key]);
        if (!Number.isInteger(value) || value < min || value > max) {
            throw new Error(`Проверьте значение настройки «${ROOM_SETTING_LABELS[key]}» (${min}–${max}).`);
        }
        settings[key] = value;
    }
    for (const [key, autoKey] of [["policeDepartments", "policeDepartmentsMode"], ["policeRaid", "policeRaidMode"], ["policeDefeatLimit", "policeDefeatLimitMode"]]) {
        settings[autoKey] = input[autoKey] === "manual" ? "manual" : "auto";
    }
    settings.policeDepartmentCaptureRule = POLICE_DEPARTMENT_CAPTURE_RULES.has(input.policeDepartmentCaptureRule)
        ? input.policeDepartmentCaptureRule : "none";
    const prices = input.prices ?? {};
    const priceKeys = ["banditsPrice", "generalsPrice", "monopolyPrice", "territoriesPrice"];
    settings.prices = {};
    for (const key of priceKeys) {
        const value = Number(prices[key]);
        if (!Number.isInteger(value) || Math.abs(value) > 1000000) throw new Error("Проверьте настройки доходов и расходов.");
        settings.prices[key] = value;
    }
    return settings;
}

export async function client_updateRoomSettings(socket, data = {}) {
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(data.roomID);
    const room = roomsDB.get(roomID);
    if (!room || Number(room.adminPlayerID) !== playerID) return sendRoomActionError(socket, "Настройки комнаты может менять только её администратор.");
    if (!roomMembersForRoom(room).some(player => Number(player.id) === playerID)) return sendRoomActionError(socket, "Вы не состоите в этой комнате.");
    if (roomMembershipLocks.has(roomID)) return sendRoomActionError(socket, "Комната сейчас обновляется. Повторите попытку через секунду.");
    roomMembershipLocks.add(roomID);
    try {
    const isLobby = room.gameState?.activePhase === "lobby";
    const name = typeof data.name === "string" ? data.name.trim() : "";
    const maxPlayers = Number(data.maxPlayers);
    const map = [...mapsDB.values()].find(item => String(item.id) === String(data.mapID));
    if (name.length < 3 || name.length > 40) return sendRoomActionError(socket, "Название комнаты должно содержать от 3 до 40 символов.");
    if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 8) {
        return sendRoomActionError(socket, "Максимальное число играющих должно быть от 2 до 8.");
    }
    if (!map) return sendRoomActionError(socket, "Выберите существующую карту.");
    const newPassword = typeof data.newPassword === "string" ? data.newPassword : "";
    if (newPassword.length > 128) return sendRoomActionError(socket, "Пароль комнаты не может быть длиннее 128 символов.");
    let gameSettings;
    try { gameSettings = normalizedRoomSettings(data.gameSettings ?? {},
        room.gameSettings?.nextGameConfig?.gameSettings ?? room.gameSettings ?? {}, roomMembersForRoom(room)); }
    catch (error) { return sendRoomActionError(socket, error.message || "Проверьте настройки игры."); }
    delete gameSettings.nextGameConfig;
    if (gameSettings.playingPlayerIDs.length > maxPlayers) return sendRoomActionError(socket, "Число выбранных игроков превышает установленный максимум.");

    const stagedConfig = room.gameSettings?.nextGameConfig;
    const passwordBase = isLobby ? room.passwordHash : stagedConfig?.passwordHash ?? room.passwordHash;
    const nextPasswordHash = data.removePassword ? null : newPassword ? hashPassword(newPassword) : passwordBase ?? null;
    const config = { name, map: map.name, maxPlayers, passwordHash: nextPasswordHash, gameSettings };
    const members = roomMembersForRoom(room);
    const previousColors = new Map(members.map(member => [Number(member.id), member.color]));
    const colors = new Map((data.playerColors ?? []).map(item => [Number(item.playerID), String(item.color)]));
    const allowedColors = /^#[0-9a-f]{6}$/i;
    for (const member of members) {
        const color = colors.get(Number(member.id));
        if (color && allowedColors.test(color)) member.color = color;
    }
    const previous = isLobby ? room : stagedConfig ?? room;
    const configChanged = previous.name !== name || previous.map !== map.name || Number(previous.maxPlayers) !== maxPlayers
        || JSON.stringify(previous.gameSettings ?? {}) !== JSON.stringify(gameSettings);
    const colorsChanged = members.some(member => previousColors.get(Number(member.id)) !== member.color);
    const passwordChanged = Boolean(data.removePassword && passwordBase) || Boolean(newPassword);
    const patch = isLobby ? { ...config, playersState: room.playersState }
        : { gameSettings: { ...(room.gameSettings ?? {}), nextGameConfig: config } };
    if (configChanged || passwordChanged || colorsChanged) {
        const saved = await writeDatabaseObject("rooms", "id", roomID, patch);
        if (!saved || saved.databaseError) {
            console.error(`[ROOM SETTINGS] Failed to save room ${roomID}:`, saved?.databaseError ?? "No room row returned");
            return sendRoomActionError(socket, `Не удалось сохранить настройки комнаты: ${saved?.databaseError ?? "строка комнаты не найдена в базе"}`);
        }
    }
    Object.assign(room, patch);
    const summary = roomSummary(room);
    for (const member of roomMembersForRoom(room)) {
        sendToPlayer(Number(member.id), { command: "roomSettingsUpdated", room: summary,
            gameSettings: room.gameSettings, nextGameConfig: publicNextGameConfig(room.gameSettings?.nextGameConfig),
            playersState: room.playersState, roomMembers: members, membersChanged: true });
    }
    } finally {
        roomMembershipLocks.delete(roomID);
    }
}

export async function client_joinRoom(socket, data = {}) {
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(data.roomID);
    const room = roomsDB.get(roomID);
    const player = playersDB.get(playerID);
    if (!playerID || !player) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы подключиться к комнате.");
    if (!room) return sendRoomActionError(socket, "Комната не найдена.");
    if (roomMembershipLocks.has(roomID)) return sendRoomActionError(socket, "Комната сейчас обновляется. Попробуйте ещё раз.");
    roomMembershipLocks.add(roomID);
    try {
        const members = roomMembersForRoom(room);
        const currentPlayers = room.playersState ?? [];
        if (members.some(item => Number(item.id) === playerID)) {
            const playerRooms = (player.rooms ?? []).map(Number);
            if (!playerRooms.includes(roomID)) {
                playerRooms.push(roomID);
                const playerSaved = await writeDatabaseValue("players", "id", playerID, "rooms", playerRooms);
                if (!playerSaved) return sendRoomActionError(socket, "Не удалось восстановить доступ к комнате. Попробуйте ещё раз.");
                player.rooms = playerRooms;
            }
            sendToSocket(socket, { command: "RoomConnection", room: roomSummary(room), playerID });
            return;
        }
        const isLobby = room.gameState?.activePhase === "lobby";
        const inviteIndex = data.inviteId ? (room.gameState.pendingInvites ?? []).findIndex(item => item.id === data.inviteId && Number(item.playerID) === playerID) : -1;
        const acceptedInvite = inviteIndex >= 0 && Number(data.invitedPlayerID) === playerID;
        if (room.passwordHash && !acceptedInvite && !verifyPassword(String(data.password ?? ""), room.passwordHash)) {
            return sendRoomActionError(socket, "Неверный пароль комнаты.");
        }
        const nextMembers = [...members, makeRoomPlayer(player, members)];
        const nextPlayers = isLobby ? nextMembers : currentPlayers;
        const nextSettings = { ...(room.gameSettings ?? {}) };
        const staged = nextSettings.nextGameConfig;
        const stagedSettings = { ...(staged?.gameSettings ?? nextSettings) };
        delete stagedSettings.nextGameConfig;
        const priorRoomOrder = stagedSettings.roomPlayerOrder ?? members.map(item => Number(item.id));
        const roomOrder = [...priorRoomOrder.map(Number), playerID];
        stagedSettings.roomPlayerOrder = roomOrder;
        stagedSettings.playingPlayerIDs ??= [...(stagedSettings.playerOrder ?? roomOrder)];
        stagedSettings.playerOrder ??= [...stagedSettings.playingPlayerIDs];
        if (isLobby) {
            nextSettings.roomPlayerOrder = roomOrder;
            nextSettings.playingPlayerIDs = [...stagedSettings.playingPlayerIDs];
            nextSettings.playerOrder = [...stagedSettings.playerOrder];
            nextSettings.playingPlayerIDs = nextSettings.playingPlayerIDs.filter(id => Number(id) !== playerID);
            nextSettings.playerOrder = nextSettings.playerOrder.filter(id => Number(id) !== playerID);
        } else {
            nextSettings.nextGameConfig = { name: staged?.name ?? room.name, map: staged?.map ?? room.map,
                maxPlayers: Number(staged?.maxPlayers ?? room.maxPlayers), passwordHash: staged?.passwordHash ?? room.passwordHash ?? null,
                gameSettings: stagedSettings };
        }
        const nextGameState = { ...(room.gameState ?? {}) };
        if (acceptedInvite) nextGameState.pendingInvites = (nextGameState.pendingInvites ?? []).filter((_, index) => index !== inviteIndex);
        const playerRooms = [...new Set([...(player.rooms ?? []).map(Number), roomID])];
        const roomPatch = { playersState: nextPlayers, gameSettings: nextSettings, ...(acceptedInvite ? { gameState: nextGameState } : {}) };
        const roomSaved = await writeDatabaseObject("rooms", "id", roomID, roomPatch);
        if (!roomSaved) return sendRoomActionError(socket, "Не удалось сохранить подключение к комнате.");
        const playerSaved = await writeDatabaseValue("players", "id", playerID, "rooms", playerRooms);
        if (!playerSaved) {
            await writeDatabaseObject("rooms", "id", roomID, { playersState: currentPlayers, gameSettings: room.gameSettings,
                ...(acceptedInvite ? { gameState: room.gameState } : {}) });
            return sendRoomActionError(socket, "Не удалось сохранить ваше подключение. Попробуйте ещё раз.");
        }

        room.playersState = nextPlayers;
        room.roomMembers = nextMembers;
        room.gameSettings = nextSettings;
        if (acceptedInvite) room.gameState = nextGameState;
        player.rooms = playerRooms;
        for (const member of nextPlayers) {
            if (Number(member.id) === playerID) continue;
            sendToPlayer(Number(member.id), { command: "roomSettingsUpdated", room: roomSummary(room),
                gameSettings: nextSettings, nextGameConfig: publicNextGameConfig(nextSettings.nextGameConfig),
                playersState: nextPlayers, roomMembers: nextMembers, membersChanged: true });
        }
        sendToSocket(socket, { command: "RoomConnection", room: roomSummary(room), playerID });
    } finally {
        roomMembershipLocks.delete(roomID);
    }
}

export function sendPendingRoomInvitations(playerID) {
    for (const room of roomsDB.values()) {
        const invite = (room.gameState?.pendingInvites ?? []).find(item => Number(item.playerID) === Number(playerID));
        if (!invite) continue;
        const inviter = playersDB.get(Number(invite.invitedBy));
        sendToPlayer(Number(playerID), { command: "roomInvitation", inviteId: invite.id, roomID: Number(room.id),
            roomName: room.name, map: room.map, inviterName: inviter?.name || inviter?.login || "Игрок" });
    }
}

export async function client_invitePlayer(socket, data = {}) {
    const playerID = Number(getPlayerId(socket));
    const room = roomsDB.get(Number(data.roomID));
    const login = String(data.login ?? "").trim().toLowerCase();
    if (!room || Number(room.adminPlayerID) !== playerID) return sendRoomActionError(socket, "Приглашать может только администратор комнаты.");
    const invitee = [...playersDB.values()].find(item => String(item.login ?? "").trim().toLowerCase() === login);
    if (!invitee) return sendRoomActionError(socket, "Игрок с таким логином не найден.");
    if (Number(invitee.id) === playerID || roomMembersForRoom(room).some(item => Number(item.id) === Number(invitee.id))) return sendRoomActionError(socket, "Этот игрок уже находится в комнате.");
    room.gameState.pendingInvites ??= [];
    if (room.gameState.pendingInvites.some(item => Number(item.playerID) === Number(invitee.id))) return sendRoomActionError(socket, "Приглашение этому игроку уже отправлено.");
    const invite = { id: randomUUID(), playerID: Number(invitee.id), invitedBy: playerID };
    room.gameState.pendingInvites.push(invite);
    const saved = await writeDatabaseObject("rooms", "id", room.id, { gameState: room.gameState });
    if (!saved) { room.gameState.pendingInvites.pop(); return sendRoomActionError(socket, "Не удалось сохранить приглашение."); }
    sendToSocket(socket, { command: "roomInviteSent", text: "Приглашение отправлено игроку " + (invitee.name || invitee.login) + "." });
    sendToPlayer(Number(invitee.id), { command: "roomInvitation", inviteId: invite.id, roomID: Number(room.id),
        roomName: room.name, map: room.map, inviterName: playersDB.get(playerID)?.name || playersDB.get(playerID)?.login || "Игрок" });
}

export async function client_respondRoomInvite(socket, data = {}) {
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(data.roomID);
    const room = roomsDB.get(roomID);
    if (!room) return sendRoomActionError(socket, "Комната уже недоступна.");
    const inviteIndex = (room.gameState.pendingInvites ?? []).findIndex(item => item.id === data.inviteId && Number(item.playerID) === playerID);
    if (inviteIndex < 0) return sendRoomActionError(socket, "Приглашение уже обработано или истекло.");
    if (!data.accept) {
        const invites = [...room.gameState.pendingInvites];
        room.gameState.pendingInvites.splice(inviteIndex, 1);
        if (!await writeDatabaseObject("rooms", "id", roomID, { gameState: room.gameState })) room.gameState.pendingInvites = invites;
        return;
    }
    return client_joinRoom(socket, { roomID, password: "", inviteId: data.inviteId, invitedPlayerID: playerID });
}


export async function sendLobby(playerID) { 
    //console.log("sendLobby for player " + playerID + " start");
    let playerRoomsID = readMemoryValue(playersDB, "id", playerID, "rooms");
    //console.log("playerRoomsID:", playerRoomsID);
    let playerRooms = [];
    for (let n of (playerRoomsID ?? [])) {
        let roomID = n;
        if (!roomsDB.has(Number(roomID))) continue;
        let roomName = readMemoryValue(roomsDB, "id", n, "name");
        let roomMap = readMemoryValue(roomsDB, "id", n, "map");
        let room = {
            id: roomID,
            name: roomName,
            map: roomMap
        };
        playerRooms.push(room);
        //console.log("sendLobby: playerRooms: ",n, " ", playerRooms);
    }
    sendToPlayer(playerID, { command: "lobby", rooms: playerRooms, playerID: Number(playerID) });
    //console.log("sendLobby for player " + playerID + " end");
}
 






export async function client_requestMapData(socket, request) { // функция отсылает данные карты любому 
    //console.log("client_requestMapData start");
    console.log(request);
    let roomMapInfo = readMemoryValue(mapsDB, "name", request.data.mapName, "*");

    console.log(roomMapInfo);
    sendToSocket(socket, { command: "mapData", data: roomMapInfo });
    //console.log("client_requestMapData end");
}


export async function client_requestRoomState(socket, request) { // функция отсылает данные room
    let playerID = getPlayerId(socket);
    let roomID = Number(request.data.roomID);
    
    let playerRoomsID = readMemoryValue(playersDB, "id", playerID, "rooms");
    if (!playerRoomsID.includes(roomID)) {
        sendToPlayer(playerID, { command: "errRoomState", text: "Player is not allowed to access this room" });
        return;
    }
    sendRoomState(playerID, roomID);
}

export async function client_requestQuestHand(socket, request = {}) {
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(request.data?.roomID);
    const room = roomsDB.get(roomID);
    if (!room || !(room.playersState ?? []).some(player => Number(player.id) === playerID)) return;
    const { sendPlayerQuestHand } = await import("./serverQuests.js");
    sendPlayerQuestHand(playerID, roomID);
}

export function publicActiveTurn(activeTurn) {
    const turn = activeTurn ?? {};
    const undoSnapshot = turn.phaseStartSnapshot;
    const phaseUndo = undoSnapshot
        ? { phase: undoSnapshot.phase, playerID: undoSnapshot.playerID }
        : null;
    return { hire: turn.hire ?? [], phaseUndo };
}


export async function sendRoomState(playerID, RoomID) {
    let roomID = Number(RoomID);
    let roomName = readMemoryValue(roomsDB, "id", roomID, "name");
    let roomMap = readMemoryValue(roomsDB, "id", roomID, "map");
    let gameState = readMemoryValue(roomsDB, "id", roomID, "gameState");
    let gameSettings = readMemoryValue(roomsDB, "id", roomID, "gameSettings");
    let playersState = readMemoryValue(roomsDB, "id", roomID, "playersState");
    let territoriesState = readMemoryValue(roomsDB, "id", roomID, "territoriesState");
    let activeTurn = readMemoryValue(roomsDB, "id", roomID, "activeTurn");
    const activeBattle = activeBattles.get(roomID) ?? activeTurn?.activeBattle ?? null;
    if (activeBattle) activeBattles.set(roomID, activeBattle);
    
    gameState = { ...gameState };
    gameSettings = { ...gameSettings };
    gameState.activePhase = typeof gameState.activePhase === "number"
        ? gameSettings.phaseOrder[gameState.activePhase] : gameState.activePhase;
    gameState.activePlayer = typeof gameState.activePlayer === "number"
        ? gameSettings.playerOrder[gameState.activePlayer-1] : gameState.activePlayer;
    if (gameState.setup && gameState.setup.stage !== "complete") {
        const setupPlayerID = Number(gameState.setup.activePlayer);
        const setupPlayerIndex = gameSettings.playerOrder.findIndex(id => Number(id) === setupPlayerID);
        if (setupPlayerIndex >= 0) {
            gameState.setup.playerIndex = setupPlayerIndex;
            gameState.activePlayer = setupPlayerID;
        }
        gameState.setup.targets = setupTargetsForRoom(roomsDB.get(roomID), setupPlayerID);
    }

    let questCatalog = [];
    if (Number(readMemoryValue(roomsDB, "id", roomID, "adminPlayerID")) === Number(playerID)) {
        const { publicQuestCatalog } = await import("./serverQuests.js");
        questCatalog = publicQuestCatalog(roomsDB.get(roomID));
    }
    let dataToSend = {
        roomID: roomID,
        roomName: roomName,
        roomMap: roomMap,
        maxPlayers: Number(readMemoryValue(roomsDB, "id", roomID, "maxPlayers")) || 4,
        hasPassword: Boolean(readMemoryValue(roomsDB, "id", roomID, "passwordHash")),
        gameState: gameState,
        gameSettings: gameSettings,
        nextGameConfig: publicNextGameConfig(gameSettings.nextGameConfig),
        playersState: playersState,
        roomMembers: roomMembersForRoom(roomsDB.get(roomID)),
        territoriesState: territoriesState,
        adminPlayerID: readMemoryValue(roomsDB, "id", roomID, "adminPlayerID"),
        activeTurn: publicActiveTurn(activeTurn),
        activeBattle: publicBattleState(activeBattle)
    };
    if (questCatalog.length) dataToSend.adminQuestCatalog = questCatalog;
    sendToPlayer(playerID, { command: "roomState", data: dataToSend })
    const { sendPlayerQuestHand } = await import("./serverQuests.js");
    sendPlayerQuestHand(playerID, roomID);
    //sendToSocket(socket, { command: "roomState", data: dataToSend });

}


export async function sendALL_roomUPD(type, requestData){
    let roomID = (requestData.roomID ?? requestData.id);
    let roomInfo = await readMemoryValue(roomsDB, "id", Number(roomID), "*");
    //console.log(roomInfo);
    let dataToSend = {
        updateID: `${Date.now().toString(36)}-${(++roomUpdateSequence).toString(36)}`,
        phase: type,
        updInfo:requestData
    };
    // Send once to each connected room member, even if IDs use mixed string/number types.
    const roomPlayerIDs = new Set((roomInfo.roomMembers ?? roomInfo.playersState).map(player => Number(player.id)));
    const sentPlayerIDs = new Set();
    for (const [playerID, socket] of playerSockets.entries()) {
        const normalizedPlayerID = Number(playerID);
        if (!roomPlayerIDs.has(normalizedPlayerID) || sentPlayerIDs.has(normalizedPlayerID)) continue;
        if (sendToSocket(socket, { command: "roomUPD", data: dataToSend })) {
            sentPlayerIDs.add(normalizedPlayerID);
        }
    }

}
