import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { roomsDB, activeBattles } from "../serverMemory.js";
import { writeDatabaseObject } from "../serverDatabase.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { mapForRoom, setupTargetsForRoom } from "./serverGameSetupUtils.js";
import { calculatePlayerBalance } from "./serverGameLogic.js";
import { resetQuestDeck, sendStateQuestEvidence } from "./serverQuests.js";

const n = value => Number(value);
const setupRoomLocks = new Set();

async function withSetupRoomLock(roomID, playerID, action) {
    const key = n(roomID);
    if (setupRoomLocks.has(key)) return sendError(playerID, "Идёт обновление расстановки. Повторите действие через секунду.");
    setupRoomLocks.add(key);
    try { return await action(); }
    finally { setupRoomLocks.delete(key); }
}

function sendError(playerID, text) {
    sendToPlayer(playerID, { command: "battleError", text });
}

function publicRoomState(room) {
    const gameState = structuredClone(room.gameState);
    const settings = room.gameSettings;
    gameState.activePhase = typeof gameState.activePhase === "number"
        ? settings.phaseOrder[gameState.activePhase] : gameState.activePhase;
    gameState.activePlayer = typeof gameState.activePlayer === "number"
        ? settings.playerOrder[gameState.activePlayer - 1] : gameState.activePlayer;
    if (gameState.setup && gameState.setup.stage !== "complete") {
        const setupPlayerID = gameState.setup?.activePlayer;
        gameState.setup.targets = setupTargetsForRoom(room, setupPlayerID);
    }
    return {
        roomID: room.id,
        roomName: room.name,
        roomMap: room.map,
        adminPlayerID: room.adminPlayerID ?? null,
        gameState,
        gameSettings: settings,
        playersState: room.playersState,
        territoriesState: room.territoriesState,
        activeTurn: room.activeTurn,
        activeBattle: null
    };
}

async function persistAndBroadcast(room, playerID, resetBattle = false) {
    const values = {
        gameState: room.gameState,
        playersState: room.playersState,
        territoriesState: room.territoriesState,
        activeTurn: room.activeTurn,
        gameSettings: room.gameSettings,
        questState: room.questState
    };
    const saved = await writeDatabaseObject("rooms", "id", room.id, values);
    if (!saved) return sendError(playerID, "Не удалось сохранить состояние игры.");
    Object.assign(room, values);
    roomsDB.set(n(room.id), room);
    if (resetBattle) activeBattles.delete(n(room.id));
    const state = publicRoomState(room);
    await sendALL_roomUPD("initialSetup", { roomID: room.id, roomState: state });
    for (const playerID of Object.keys(room.questState?.hands ?? {})) {
        const { sendPlayerQuestHand } = await import("./serverQuests.js");
        sendPlayerQuestHand(playerID, room.id);
    }
    return true;
}

function diceD8() {
    return Math.floor(Math.random() * 8) + 1;
}

function drawFreeTerritory(byRegion, used, regionOrder = null) {
    const availableRegions = regionOrder ?? [...byRegion.keys()];
    for (let attempt = 0; attempt < 256; attempt += 1) {
        const region = regionOrder
            ? regionOrder[Math.floor(Math.random() * regionOrder.length)]
            : diceD8();
        if (!availableRegions.includes(region)) continue;
        const territoryIDs = byRegion.get(region) ?? [];
        if (!territoryIDs.length) continue;
        const territoryID = territoryIDs[diceD8() - 1];
        if (territoryID !== undefined && !used.has(territoryID)) {
            used.add(territoryID);
            return { region, territoryID };
        }
    }
    return null;
}

export async function client_startNewGame(socket, requestData = {}) {
    const playerID = n(getPlayerId(socket));
    return withSetupRoomLock(requestData.roomID, playerID, () => startNewGame(socket, requestData));
}

async function startNewGame(socket, requestData = {}) {
    const playerID = n(getPlayerId(socket));
    const currentRoom = roomsDB.get(n(requestData.roomID));
    if (!currentRoom) return sendError(playerID, "Комната не найдена.");
    if (n(currentRoom.adminPlayerID) !== playerID) return sendError(playerID, "Только администратор комнаты может начать новую игру.");
    if (!(currentRoom.playersState ?? []).some(player => n(player.id) === playerID)) return sendError(playerID, "Вы не состоите в этой комнате.");
    const room = structuredClone(currentRoom);

    const settings = room.gameSettings ?? {};
    for (const [key, fallback] of Object.entries({ initialBandits: 20, startingMoney: 1000, policeDepartments: 3, policeBandits: 15 })) {
        if (settings[key] == null || !Number.isFinite(Number(settings[key]))) settings[key] = fallback;
    }
    const playerOrder = (settings.playerOrder ?? []).map(n);
    const playersByID = new Map((room.playersState ?? []).map(player => [n(player.id), player]));
    if (playerOrder.length < 2 || new Set(playerOrder).size !== playerOrder.length
        || playerOrder.some(id => !playersByID.has(id))) {
        return sendError(playerID, "Для начала игры проверьте очередь игроков в настройках комнаты.");
    }
    settings.initialPlayerCount = playerOrder.length;
    settings.policeRaid = (2 * settings.initialPlayerCount) - 1;
    settings.policeDepartments = settings.initialPlayerCount;

    const map = mapForRoom(room);
    const mapTerritories = (map?.territories ?? []).filter(territory => n(territory.id) > 0);
    if (!map || !mapTerritories.length) return sendError(playerID, "Не найдены территории выбранной карты.");
    const byRegion = new Map();
    for (const territory of mapTerritories) {
        const region = n(territory.region);
        if (!byRegion.has(region)) byRegion.set(region, []);
        byRegion.get(region).push(n(territory.id));
    }
    for (const ids of byRegion.values()) ids.sort((a, b) => a - b);
    if (byRegion.size !== 8 || Array.from({ length: 8 }, (_, index) => index + 1).some(region => !byRegion.has(region))
        || [...byRegion.values()].some(ids => ids.length !== 8)) {
        return sendError(playerID, "Для расстановки броском 2d8 нужна карта из 8 районов по 8 территорий.");
    }

    const initialBandits = Math.floor(n(settings.initialBandits));
    const policeBandits = Math.floor(n(settings.policeBandits));
    const departmentCount = Math.floor(n(settings.policeDepartments));
    const startingMoney = n(settings.startingMoney);
    if (!Number.isFinite(initialBandits) || !Number.isFinite(policeBandits) || !Number.isFinite(departmentCount)
        || initialBandits < 1 || policeBandits < 1 || departmentCount < 0 || startingMoney < 0
        || !Number.isFinite(startingMoney) || departmentCount > byRegion.size) {
        return sendError(playerID, "Проверьте настройки стартовых бандитов, денег и полицейских департаментов.");
    }

    const used = new Set();
    const territories = mapTerritories.map(territory => ({
        id: n(territory.id), owner: 0, region: n(territory.region), bandits: 0, activeBandits: 0
    }));
    const territoryByID = new Map(territories.map(territory => [territory.id, territory]));
    const unusedRegions = [...byRegion.keys()].sort((a, b) => a - b);
    const departmentRolls = [];
    for (let index = 0; index < departmentCount; index += 1) {
        if (!unusedRegions.length) return sendError(playerID, "Недостаточно районов для расстановки департаментов.");
        const regionIndex = Math.floor(Math.random() * unusedRegions.length);
        const region = unusedRegions.splice(regionIndex, 1)[0];
        const placement = drawFreeTerritory(byRegion, used, [region]);
        if (!placement) return sendError(playerID, `Не удалось выбрать территорию департамента в районе ${region}.`);
        const territory = territoryByID.get(placement.territoryID);
        territory.owner = -2;
        territory.bandits = policeBandits * 2;
        territory.activeBandits = territory.bandits;
        departmentRolls.push({ districtRoll: placement.region, territoryRoll: placement.territoryID % 10,
            territoryID: placement.territoryID });
    }

    const rolls = [];
    for (const id of playerOrder) {
        const placement = drawFreeTerritory(byRegion, used);
        if (!placement) return sendError(playerID, "Не хватает свободных территорий для стартовых позиций игроков.");
        const territory = territoryByID.get(placement.territoryID);
        territory.owner = id;
        territory.bandits = 1;
        territory.activeBandits = 1;
        rolls.push({ playerID: id, districtRoll: placement.region, territoryRoll: placement.territoryID % 10, territoryID: placement.territoryID });
    }

    const playersState = playerOrder.map(id => {
        const source = structuredClone(playersByID.get(id));
        source.life = 3;
        source.money = startingMoney;
        source.boss = { pos: null, active: true };
        source.generals = [];
        source.prisoners = [];
        source.balance = { playerMoney: startingMoney, playerMoneyNextMove: 0, playerBandits: initialBandits,
            playerGenerals: 0, playerMonopoly: 0, playerTerritories: 1 };
        source.banditsHire = 0;
        source.gloryPoints = 0;
        return source;
    });

    const remainingBandits = Object.fromEntries(playerOrder.map(id => [id, initialBandits - 1]));
    const firstBanditPlayer = playerOrder.find(id => remainingBandits[id] > 0);
    const setup = {
        stage: firstBanditPlayer ? "bandits" : "generals",
        activePlayer: firstBanditPlayer ?? playerOrder[0],
        playerIndex: firstBanditPlayer ? playerOrder.indexOf(firstBanditPlayer) : 0,
        initialBandits,
        remainingBandits,
        departmentRolls,
        startingRolls: rolls,
    };
    room.gameSettings = settings;
    room.territoriesState = territories;
    room.playersState = playersState;
    room.gameState = { turnNumber: 1, activePhase: "setup", activePlayer: setup.playerIndex + 1, policeLevel: 0, setup };
    room.activeTurn = { hire: [], move: [], attack: [], balance: [], attackOccurred: false };
    try { await resetQuestDeck(room); }
    catch (error) { return sendError(playerID, error?.message || "Не удалось создать колоду квестов."); }
    return persistAndBroadcast(room, playerID, true);
}

export async function client_setupPlacement(socket, requestData = {}) {
    const playerID = n(getPlayerId(socket));
    return withSetupRoomLock(requestData.roomID, playerID, () => setupPlacement(socket, requestData));
}

async function setupPlacement(socket, requestData = {}) {
    const playerID = n(getPlayerId(socket));
    const currentRoom = roomsDB.get(n(requestData.roomID));
    if (!currentRoom) return sendError(playerID, "Комната не найдена.");
    const room = structuredClone(currentRoom);
    const setup = room.gameState?.setup;
    if (room.gameState?.activePhase !== "setup" || !setup || setup.stage === "complete") {
        return sendError(playerID, "Стартовая расстановка уже завершена.");
    }
    if (n(setup.activePlayer) !== playerID) return sendError(playerID, "Сейчас очередь другого игрока.");

    const targetID = n(requestData.territoryID);
    const targets = setupTargetsForRoom(room, playerID);
    if (!targets.includes(targetID)) return sendError(playerID, "Выберите одну из подсвеченных территорий.");
    const territory = room.territoriesState.find(item => n(item.id) === targetID);
    let startingBalance = null;
    if (setup.stage === "bandits") {
        territory.owner = playerID;
        territory.bandits = (n(territory.bandits) || 0) + 1;
        territory.activeBandits = territory.bandits;
        setup.remainingBandits[playerID] -= 1;
        let nextPlayerIndex = setup.playerIndex;
        for (let attempts = 0; attempts < room.gameSettings.playerOrder.length; attempts += 1) {
            nextPlayerIndex = (nextPlayerIndex + 1) % room.gameSettings.playerOrder.length;
            const nextID = n(room.gameSettings.playerOrder[nextPlayerIndex]);
            if (setup.remainingBandits[nextID] > 0) {
                setup.activePlayer = nextID;
                setup.playerIndex = nextPlayerIndex;
                break;
            }
        }
        if (Object.values(setup.remainingBandits).every(value => value <= 0)) {
            setup.stage = "generals";
            setup.playerIndex = 0;
            setup.activePlayer = n(room.gameSettings.playerOrder[0]);
        }
    } else if (setup.stage === "generals") {
        const player = room.playersState.find(item => n(item.id) === playerID);
        player.generals = [{ id: `${playerID}:general:1`, pos: targetID, active: true }];
        setup.playerIndex += 1;
        if (setup.playerIndex >= room.gameSettings.playerOrder.length) {
            setup.stage = "bosses";
            setup.playerIndex = 0;
        }
        setup.activePlayer = n(room.gameSettings.playerOrder[setup.playerIndex]);
    } else if (setup.stage === "bosses") {
        const player = room.playersState.find(item => n(item.id) === playerID);
        player.boss = { pos: targetID, active: true };
        setup.playerIndex += 1;
        if (setup.playerIndex >= room.gameSettings.playerOrder.length) {
            setup.stage = "complete";
            delete room.gameState.setup;
            room.gameState.turnNumber = 1;
            room.gameState.activePlayer = 1;
            room.gameState.activePhase = 0;
            const firstPlayerID = n(room.gameSettings.playerOrder[0]);
            if (room.questState) {
                room.questState.playerTurnSerials ??= {};
                room.questState.playerTurnSerials[String(firstPlayerID)] = 1;
            }
            startingBalance = calculatePlayerBalance(room, firstPlayerID);
            room.playersState.find(item => n(item.id) === firstPlayerID).balance = startingBalance;
        } else {
            setup.activePlayer = n(room.gameSettings.playerOrder[setup.playerIndex]);
            room.gameState.activePlayer = setup.playerIndex + 1;
        }
    }

    if (room.gameState.activePhase === "setup") {
        room.gameState.activePlayer = setup.playerIndex + 1;
    }
    const saved = await persistAndBroadcast(room, playerID);
    if (!saved) return;
    if (startingBalance) {
        await sendStateQuestEvidence(room, "setup");
        await sendALL_roomUPD("nextPhase", {
            roomID: room.id,
            activePlayer: n(room.gameSettings.playerOrder[0]),
            activePhase: "balance",
            policeLevel: room.gameState.policeLevel,
            balance: startingBalance
        });
    }
    return true;
}
