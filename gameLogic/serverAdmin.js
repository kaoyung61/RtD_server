import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { roomsDB, withRoomStateLock } from "../serverMemory.js";
import { writeDatabaseObject } from "../serverDatabase.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";

const n = value => Number(value);
const finite = value => Number.isFinite(Number(value));
const clampCount = value => Math.max(0, Math.min(100000, Math.floor(Number(value) || 0)));

function sendError(playerID, text) {
    sendToPlayer(playerID, { command: "battleError", text });
}

function validPosition(value, territories, allowNull = true) {
    if (allowNull && (value === null || value === "")) return null;
    const position = Number(value);
    return territories.some(item => n(item.id) === position) ? position : undefined;
}

function ownsPosition(position, territories, ownerID) {
    return territories.some(item => n(item.id) === position && n(item.owner) === n(ownerID));
}

function syncManualPrisonEntry(player, kind, generalID, jailed, capturedTerritoryID = null) {
    const before = JSON.stringify(player.prisoners ?? []);
    player.prisoners ??= [];
    const generalKey = String(generalID ?? "");
    for (const batch of player.prisoners) {
        if (kind === "boss") batch.boss = false;
        else batch.generalIds = (Array.isArray(batch.generalIds) ? batch.generalIds : []).filter(id => String(id) !== generalKey);
    }
    if (jailed) {
        const raidID = `admin:${player.id}`;
        let batch = player.prisoners.find(item => String(item.raidID) === raidID);
        if (!batch) {
            batch = { raidID, capturedTerritoryID: capturedTerritoryID ?? 0, bandits: 0, generalIds: [], boss: false, adminManual: true };
            player.prisoners.push(batch);
        }
        if (kind === "boss") batch.boss = true;
        else if (!batch.generalIds.some(id => String(id) === generalKey)) batch.generalIds.push(generalID);
    }
    player.prisoners = player.prisoners.filter(batch => Number(batch.bandits) > 0 || batch.boss || (batch.generalIds ?? []).length > 0);
    return before !== JSON.stringify(player.prisoners);
}

export async function client_adminEditGame(socket, request = {}) {
    const playerID = n(getPlayerId(socket));
    const roomID = n(request.roomID);
    return withRoomStateLock(roomID, async () => {
        const room = roomsDB.get(roomID);
        if (!room) return sendError(playerID, "Комната не найдена.");
        if (n(room.adminPlayerID) !== playerID) return sendError(playerID, "Редактировать игру может только администратор комнаты.");
        if (!Array.isArray(room.territoriesState) || !Array.isArray(room.playersState)) return sendError(playerID, "Сначала начните игру.");
        if (room.gameState?.setup && room.gameState.setup.stage !== "complete") return sendError(playerID, "Дождитесь завершения начальной расстановки.");
        if (room.gameState?.gameResult || room.gameState?.gloryWinner) return sendError(playerID, "Нельзя редактировать завершённую игру.");

        const player = request.playerID == null ? null : room.playersState.find(item => n(item.id) === n(request.playerID));
        const territory = request.territoryID == null ? null : room.territoriesState.find(item => n(item.id) === n(request.territoryID));
        if (request.playerID != null && !player) return sendError(playerID, "Игрок не найден.");
        if (request.territoryID != null && !territory) return sendError(playerID, "Территория не найдена.");
        const playerChanges = {};
        const territoryChanges = {};
        const gameStateChanges = {};
        const fields = request.fields ?? {};

        for (const key of ["playerMoney", "gloryPoints"]) {
            if (!Object.hasOwn(fields, key)) continue;
            if (!player || !finite(fields[key])) return sendError(playerID, "Укажите игрока и корректное числовое значение.");
            const value = Number(fields[key]);
            if (key === "gloryPoints") player.gloryPoints = clampCount(value);
            else {
                player.balance ??= { playerMoney: 0, playerMoneyNextMove: 0 };
                const delta = value - (Number(player.balance.playerMoney) || 0);
                player.balance.playerMoney = value;
                player.balance.playerMoneyNextMove = (Number(player.balance.playerMoneyNextMove) || 0) + delta;
                if (Object.hasOwn(player, "money")) player.money = value;
            }
            playerChanges[key] = key === "playerMoney" ? { ...player.balance } : player.gloryPoints;
        }
        if (Object.hasOwn(fields, "bossLife")) {
            const life = Number(fields.bossLife);
            if (!player || !Number.isInteger(life) || life < 1 || life > 100) return sendError(playerID, "Жизни босса должны быть целым числом от 1 до 100.");
            player.life = life;
            playerChanges.life = life;
        }
        if (Object.hasOwn(fields, "eliminated")) {
            if (!player) return sendError(playerID, "Укажите игрока для изменения состояния.");
            player.eliminated = Boolean(fields.eliminated);
            if (player.eliminated) {
                room.gameSettings.playingPlayerIDs = (room.gameSettings.playingPlayerIDs ?? room.gameSettings.playerOrder ?? [])
                    .filter(id => n(id) !== n(player.id));
            } else if (!(room.gameSettings.playingPlayerIDs ?? []).some(id => n(id) === n(player.id))) {
                room.gameSettings.playingPlayerIDs ??= [...(room.gameSettings.playerOrder ?? [])];
                room.gameSettings.playingPlayerIDs.push(n(player.id));
            }
            playerChanges.eliminated = player.eliminated;
        }
        if (Object.hasOwn(fields, "prisoners")) {
            if (!player || !Array.isArray(fields.prisoners)) return sendError(playerID, "Укажите арестованных в корректном формате.");
            player.prisoners = structuredClone(fields.prisoners);
            playerChanges.prisoners = structuredClone(player.prisoners);
        }
        if (Object.hasOwn(fields, "bossState") || Object.hasOwn(fields, "bossPos")) {
            if (!player) return sendError(playerID, "Укажите игрока для изменения босса.");
            const state = String(fields.bossState ?? fields.bossPos ?? "");
            const jailed = state === "prison";
            const position = jailed ? null : validPosition(state, room.territoriesState, false);
            if (position === undefined) return sendError(playerID, "Босс должен находиться на территории или в тюрьме.");
            if (!jailed && !ownsPosition(position, room.territoriesState, player.id)) return sendError(playerID, "Выберите территорию владельца босса.");
            const oldPosition = player.boss?.pos ?? null;
            player.boss ??= { pos: null, active: true };
            player.boss.pos = position;
            player.boss.active = position !== null;
            if (jailed) player.boss.inPrison = true;
            else delete player.boss.inPrison;
            playerChanges.boss = structuredClone(player.boss);
            if (syncManualPrisonEntry(player, "boss", null, jailed, oldPosition)) playerChanges.prisoners = structuredClone(player.prisoners);
        }
        if (Object.hasOwn(fields, "generalStates")) {
            if (!player || !Array.isArray(fields.generalStates)) return sendError(playerID, "Укажите положение генералов в корректном формате.");
            player.generals ??= [];
            const removedIndexes = new Set();
            const originalCount = player.generals.length;
            for (const state of fields.generalStates) {
                const index = Number(state?.index);
                if (state?.status === "remove") {
                    if (!Number.isInteger(index) || index < 0 || index >= originalCount) return sendError(playerID, "Удаляемый генерал не найден.");
                    removedIndexes.add(index);
                    continue;
                }
                let general = Number.isInteger(index) ? player.generals[index] : null;
                const isNew = !general && state?.isNew === true && index === player.generals.length;
                if (!general && !isNew) return sendError(playerID, "Один из выбранных генералов не найден.");
                const status = String(state.status ?? "");
                if (!["prison", "territory"].includes(status)) return sendError(playerID, "Выберите корректное положение генерала.");
                const jailed = status === "prison";
                const oldPosition = general?.pos ?? null;
                const position = jailed ? null : validPosition(state.territoryID, room.territoriesState, false);
                if (position === undefined) return sendError(playerID, "Выберите территорию или задайте положение генерала.");
                if (!jailed && !ownsPosition(position, room.territoriesState, player.id)) return sendError(playerID, "Выберите территорию владельца генерала.");
                if (isNew) {
                    general = { id: `${player.id}:general:${Date.now()}:${index}`, pos: null, active: false };
                    player.generals.push(general);
                }
                general.id ??= `${player.id}:general:admin:${index}`;
                general.pos = position;
                general.active = position !== null;
                if (jailed) general.inPrison = true;
                else delete general.inPrison;
                if (syncManualPrisonEntry(player, "general", general.id, jailed, oldPosition)) playerChanges.prisoners = structuredClone(player.prisoners);
            }
            for (const index of [...removedIndexes].sort((a, b) => b - a)) {
                const general = player.generals[index];
                if (general.id != null && syncManualPrisonEntry(player, "general", general.id, false)) {
                    playerChanges.prisoners = structuredClone(player.prisoners);
                }
                player.generals.splice(index, 1);
            }
            if (fields.generalStates.length) playerChanges.generals = structuredClone(player.generals);
        }

        for (const key of ["owner", "bandits", "activeBandits", "region"]) {
            if (!Object.hasOwn(fields, key)) continue;
            if (!territory || !finite(fields[key])) return sendError(playerID, "Укажите территорию и корректное значение.");
            if (key === "owner") {
                const owner = Number(fields[key]);
                if (![0, -1, -2, ...room.playersState.map(item => n(item.id))].includes(owner)) return sendError(playerID, "Такого владельца территории не существует.");
                territory.owner = owner;
            } else if (key === "region") {
                const region = Math.floor(Number(fields[key]));
                if (region < 1 || region > 999) return sendError(playerID, "Номер района должен быть от 1 до 999.");
                territory.region = region;
            } else territory[key] = clampCount(fields[key]);
            territoryChanges[key] = territory[key];
        }
        if (Object.hasOwn(fields, "policeLevel")) {
            if (!finite(fields.policeLevel)) return sendError(playerID, "Укажите корректный уровень полиции.");
            room.gameState.policeLevel = clampCount(fields.policeLevel);
            gameStateChanges.policeLevel = room.gameState.policeLevel;
        }
        if (Object.hasOwn(fields, "activePhase")) {
            if (!room.gameSettings.phaseOrder.includes(fields.activePhase)) return sendError(playerID, "Выберите фазу из настроек игры.");
            room.gameState.activePhase = room.gameSettings.phaseOrder.indexOf(fields.activePhase);
            gameStateChanges.activePhase = room.gameState.activePhase;
        }
        if (Object.hasOwn(fields, "activePlayer")) {
            if (!room.gameSettings.playerOrder.some(id => n(id) === n(fields.activePlayer))) return sendError(playerID, "Выберите игрока из очереди игры.");
            room.gameState.activePlayer = room.gameSettings.playerOrder.findIndex(id => n(id) === n(fields.activePlayer)) + 1;
            gameStateChanges.activePlayer = room.gameState.activePlayer;
        }
        if (Object.hasOwn(fields, "turnNumber")) {
            if (!finite(fields.turnNumber) || Number(fields.turnNumber) < 1) return sendError(playerID, "Номер хода должен быть не меньше 1.");
            room.gameState.turnNumber = Math.floor(Number(fields.turnNumber));
            gameStateChanges.turnNumber = room.gameState.turnNumber;
        }
        if (!Object.keys(playerChanges).length && !Object.keys(territoryChanges).length && !Object.keys(gameStateChanges).length) {
            return sendError(playerID, "Нет изменений для применения.");
        }

        const saved = await writeDatabaseObject("rooms", "id", roomID, {
            gameState: room.gameState, gameSettings: room.gameSettings,
            playersState: room.playersState, territoriesState: room.territoriesState,
            activeTurn: room.activeTurn
        });
        if (!saved || saved.databaseError) return sendError(playerID, "Не удалось сохранить изменения игры.");
        const stateChanges = { ...gameStateChanges };
        if (playerChanges.gloryPoints !== undefined) stateChanges.gloryWinner = room.gameState.gloryWinner ?? null;
        await sendALL_roomUPD("adminEdit", { roomID,
            roomDelta: {
                gameState: { changes: stateChanges, unset: [] },
                players: player ? [{ id: player.id, changes: playerChanges, unset: [] }] : [],
                territories: territory ? [{ id: territory.id, changes: territoryChanges, unset: [] }]
                    : []
            },
            playerID: player ? n(player.id) : null, playerName: player?.name ?? null,
            territoryID: territory ? n(territory.id) : null,
            territoryOwner: territory ? territory.owner : null
        });
    });
}
