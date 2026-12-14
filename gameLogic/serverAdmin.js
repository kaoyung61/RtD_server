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
        if (Object.hasOwn(fields, "ownedBandits")) {
            if (!player || !finite(fields.ownedBandits)) return sendError(playerID, "Укажите игрока и корректное количество бандитов.");
            let remaining = clampCount(fields.ownedBandits);
            const ownedTerritories = room.territoriesState.filter(item => n(item.owner) === n(player.id));
            for (const item of ownedTerritories) {
                const next = Math.min(remaining, clampCount(item.bandits));
                item.bandits = next;
                item.activeBandits = Math.min(clampCount(item.activeBandits), next);
                remaining -= next;
            }
            if (remaining > 0) {
                const recipient = ownedTerritories.find(item => n(item.id) === n(player.boss?.pos)) ?? ownedTerritories[0];
                if (!recipient) return sendError(playerID, "У игрока нет территории, куда можно добавить бандитов.");
                recipient.bandits += remaining;
                recipient.activeBandits += remaining;
            }
            for (const item of ownedTerritories) if (n(item.bandits) === 0) item.owner = 0;
            playerChanges.ownedBandits = true;
        }
        if (Object.hasOwn(fields, "bossPos")) {
            const position = validPosition(fields.bossPos, room.territoriesState);
            if (!player || position === undefined) return sendError(playerID, "Выберите существующую территорию для босса.");
            player.boss ??= { pos: null, active: true };
            player.boss.pos = position;
            player.boss.inPrison = false;
            playerChanges.boss = structuredClone(player.boss);
        }
        if (Object.hasOwn(fields, "generalPositions")) {
            if (!player || !Array.isArray(fields.generalPositions)) return sendError(playerID, "Укажите позиции генералов списком.");
            const positions = fields.generalPositions.map(value => validPosition(value, room.territoriesState, false));
            if (positions.some(value => value === undefined)) return sendError(playerID, "Одна из территорий для генерала не найдена.");
            player.generals = positions.map((pos, index) => ({ ...(player.generals?.[index] ?? {}), pos, active: true, inPrison: false }));
            playerChanges.generals = structuredClone(player.generals);
        }
        if (Object.hasOwn(fields, "prisoners")) {
            if (!player || !Array.isArray(fields.prisoners)) return sendError(playerID, "Укажите арестованных в корректном формате.");
            player.prisoners = structuredClone(fields.prisoners);
            playerChanges.prisoners = structuredClone(player.prisoners);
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
                players: player ? [{ id: player.id, changes: Object.fromEntries(Object.entries(playerChanges).filter(([key]) => key !== "ownedBandits")), unset: [] }] : [],
                territories: territory ? [{ id: territory.id, changes: territoryChanges, unset: [] }]
                    : playerChanges.ownedBandits ? room.territoriesState.map(item => ({ id: item.id, changes: { owner: item.owner, bandits: item.bandits, activeBandits: item.activeBandits }, unset: [] })) : []
            },
            playerID: player ? n(player.id) : null, playerName: player?.name ?? null,
            territoryID: territory ? n(territory.id) : null,
            territoryOwner: territory ? territory.owner : null
        });
    });
}
