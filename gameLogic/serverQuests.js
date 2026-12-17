import { randomUUID } from "node:crypto";
import { roomsDB, mapsDB, withRoomStateLock } from "../serverMemory.js";
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { awardGlory } from "./glory.js";

const num = value => Number(value);
const roomLocks = new Map();
const clone = value => structuredClone(value);

async function withQuestRoomLock(roomID, action) {
    const key = num(roomID);
    const previous = roomLocks.get(key) ?? Promise.resolve();
    let release;
    const currentLock = new Promise(resolve => { release = resolve; });
    const chain = previous.then(() => currentLock);
    roomLocks.set(key, chain);
    await previous;
    try { return await action(); }
    finally {
        release();
        if (roomLocks.get(key) === chain) roomLocks.delete(key);
    }
}

function shuffle(items) {
    for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
}

export function createQuestState(room, map) {
    const definitions = Array.isArray(map?.quests) ? map.quests : [];
    if (!definitions.length) throw new Error("В выбранной карте нет колоды квестов.");
    const drawPile = [];
    for (const definition of definitions) {
        const quantity = Math.floor(num(definition.quantity));
        if (!Number.isFinite(quantity) || quantity < 1 || !definition.condition || !definition.phase) {
            throw new Error(`Некорректное описание квеста ${definition.id ?? "?"}.`);
        }
        for (let i = 0; i < quantity; i++) drawPile.push({ instanceId: randomUUID(), questId: definition.id, definition: clone(definition) });
    }
    shuffle(drawPile);
    for (const card of drawPile) card.issuedAfterSeq = 0;
    const players = (room.gameSettings?.playingPlayerIDs ?? room.gameSettings?.playerOrder ?? []).map(num);
    const handSize = Math.max(1, Math.floor(num(room.gameSettings?.questHandSize) || 3));
    if (drawPile.length < players.length * handSize) throw new Error("В колоде недостаточно карточек для раздачи.");
    const hands = Object.fromEntries(players.map(id => [String(id), drawPile.splice(0, handSize)]));
    const playerTurnSerials = Object.fromEntries(players.map(id => [String(id), 0]));
    return { schemaVersion: 1, deckId: randomUUID(), drawPile, hands, events: [], recaptureWindows: [], playerTurnSerials, claimedTurns: {} };
}

function ensureQuestTurnTracking(state, room) {
    state.deckId ??= randomUUID();
    const playerIDs = (room?.gameSettings?.playingPlayerIDs ?? room?.gameSettings?.playerOrder ?? []).map(num);
    if (!state.playerTurnSerials || typeof state.playerTurnSerials !== "object") {
        state.playerTurnSerials = Object.fromEntries(playerIDs.map(id => [String(id), 1]));
    }
    state.claimedTurns ??= {};
    for (const id of playerIDs) {
        const key = String(id);
        if (!Object.hasOwn(state.playerTurnSerials, key) || !Number.isFinite(Number(state.playerTurnSerials[key]))) state.playerTurnSerials[key] = 1;
    }
}

export function sendPlayerQuestHand(playerID, roomID) {
    const room = roomsDB.get(num(roomID));
    if (room?.gameState?.setup && room.gameState.setup.stage !== "complete") return;
    const hand = room?.questState?.hands?.[String(num(playerID))];
    if (hand) {
        ensureQuestTurnTracking(room.questState, room);
        sendToPlayer(num(playerID), { command: "questHand", roomID: num(roomID), cards: clone(hand),
            turnSerial: Number(room.questState.playerTurnSerials[String(num(playerID))]) || 0,
            deckId: room.questState.deckId });
    }
}

export function publicQuestCatalog(room) {
    const definitions = questDefinitionsForRoom(room);
    return definitions.map(quest => ({ id: quest.id, name: quest.name ?? quest.title ?? quest.text ?? `Квест ${quest.id}` }));
}

function questDefinitionsForRoom(room) {
    const normalize = value => String(value).replace(/\.(png|jpg|jpeg|webp)$/i, "").replace(/_map$/i, "")
        .replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    const map = [...mapsDB.values()].find(item => item.name === room?.map || String(item.id) === String(room?.map))
        ?? [...mapsDB.values()].find(item => normalize(item.name) === normalize(room?.map));
    return map?.quests ?? [];
}

export async function resetQuestDeck(room) {
    const normalize = value => String(value).replace(/\.(png|jpg|jpeg|webp)$/i, "").replace(/_map$/i, "")
        .replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    const map = [...mapsDB.values()].find(item => item.name === room.map || String(item.id) === String(room.map))
        ?? [...mapsDB.values()].find(item => normalize(item.name) === normalize(room.map));
    room.questState = createQuestState(room, map);
}

export async function client_adminReplaceQuest(socket, request = {}) {
    const adminID = num(getPlayerId(socket));
    const roomID = num(request.roomID);
    return withRoomStateLock(roomID, () => withQuestRoomLock(roomID, async () => {
        const room = roomsDB.get(roomID);
        if (!room) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Комната не найдена." });
        if (num(room.adminPlayerID) !== adminID) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Менять квесты может только администратор комнаты." });
        if (!room.questState) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "В этой комнате нет колоды квестов." });
        if (room.gameState?.setup && room.gameState.setup.stage !== "complete") return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Дождитесь завершения начальной расстановки." });
        if (room.gameState?.gameResult || room.gameState?.gloryWinner) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Нельзя менять квесты в завершённой игре." });
        const targetID = num(request.targetPlayerID);
        const target = room.playersState?.find(player => num(player.id) === targetID);
        const questState = clone(room.questState);
        const hand = questState.hands?.[String(targetID)];
        const slot = Number(request.slot);
        if (!target || !Array.isArray(hand) || !Number.isInteger(slot) || slot < 1 || slot > hand.length) {
            return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Игрок или слот квеста не найден." });
        }
        if (questState.drawPile?.length) {
            let replacement;
            if (request.questId == null) {
                [replacement] = questState.drawPile.splice(0, 1);
            } else {
                const definition = questDefinitionsForRoom(room).find(item => String(item.id) === String(request.questId));
                if (!definition) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Такого квеста нет в колоде этой карты." });
                const replacementIndex = questState.drawPile.findIndex(card => String(card.questId) === String(request.questId));
                if (replacementIndex >= 0) [replacement] = questState.drawPile.splice(replacementIndex, 1);
                else {
                    questState.drawPile.shift();
                    replacement = { instanceId: randomUUID(), questId: definition.id, definition: clone(definition) };
                }
            }
            const [removed] = hand.splice(slot - 1, 1, replacement);
            questState.drawPile.push(removed);
        } else {
            return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "В колоде закончились карты для замены." });
        }
        questState.hands[String(targetID)] = hand;
        const saved = await writeDatabaseObject("rooms", "id", roomID, { questState });
        if (!saved || saved.databaseError) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Не удалось сохранить замену квеста." });
        room.questState = questState;
        sendPlayerQuestHand(targetID, roomID);
        sendToPlayer(adminID, { command: "adminQuestResult", ok: true, targetPlayerID: targetID, slot, text: "Квест заменён." });
    }));
}

export function recordQuestEvent(room, event) {
    const state = room?.questState;
    if (!state) return null;
    ensureQuestTurnTracking(state, room);
    const playerID = num(event.playerID);
    const turnSerial = Number(state.playerTurnSerials[String(playerID)]) || 0;
    const item = { ...clone(event), eventId: randomUUID(), seq: (state.events.at(-1)?.seq ?? 0) + 1,
        turnSerial, deckId: state.deckId };
    state.events.push(item);
    if (state.events.length > 50) state.events.splice(0, state.events.length - 50);
    return item;
}

export async function sendQuestEvidence(room, event) {
    return withQuestRoomLock(room.id, async () => {
        const record = recordQuestEvent(room, event);
        if (!record) return;
        sendToPlayer(num(record.playerID), { command: "questEvidence", roomID: num(room.id), event: clone(record) });
    });
}

export async function sendStateQuestEvidence(room, completedPhase) {
    return withQuestRoomLock(room.id, async () => {
        if (!room?.questState) return;
        const evidence = (room.playersState ?? []).map(player => {
            const playerID = num(player.id);
            return recordQuestEvent(room, { phase: "state", completedPhase, playerID, ...stateFacts(room, playerID) });
        }).filter(Boolean);
        for (const event of evidence) {
            sendToPlayer(num(event.playerID), { command: "questEvidence", roomID: num(room.id), event: clone(event) });
        }
    });
}

export async function noteTerritoryCapture(room, territoryID, previousOwner, newOwner, recaptured = false) {
    return withQuestRoomLock(room.id, async () => {
        const state = room?.questState;
        if (!state) return;
        state.recaptureWindows ??= [];
        const index = state.recaptureWindows.findIndex(item => num(item.territoryID) === num(territoryID) && num(item.playerID) === num(newOwner));
        if (recaptured && index >= 0) state.recaptureWindows.splice(index, 1);
        else if (num(previousOwner) > 0 && num(previousOwner) !== num(newOwner)) {
            state.recaptureWindows = state.recaptureWindows.filter(item => !(num(item.territoryID) === num(territoryID) && num(item.playerID) === num(previousOwner)));
            state.recaptureWindows.push({ territoryID: num(territoryID), playerID: num(previousOwner) });
        }
    });
}

export async function expireRecaptureWindows(room, playerID) {
    return withQuestRoomLock(room.id, async () => {
        if (room?.questState?.recaptureWindows) {
            room.questState.recaptureWindows = room.questState.recaptureWindows.filter(item => num(item.playerID) !== num(playerID));
        }
    });
}

function parseComparator(value) {
    if (typeof value === "number") return actual => actual === value;
    if (typeof value !== "string") return null;
    const match = value.match(/^\s*(<=|>=|<|>|=)?\s*(-?\d+)\s*$/);
    if (!match) return null;
    const op = match[1] || "="; const expected = Number(match[2]);
    return actual => ({ "<": actual < expected, ">": actual > expected, "<=": actual <= expected,
        ">=": actual >= expected, "=": actual === expected })[op];
}

function stateFacts(room, playerID) {
    const player = room.playersState.find(item => num(item.id) === playerID);
    const owned = room.territoriesState.filter(item => num(item.owner) === playerID);
    return {
        bandits: owned.reduce((sum, item) => sum + (num(item.bandits) || 0), 0)
            + (Array.isArray(player?.prisoners) ? player.prisoners : []).reduce((sum, item) => sum + (num(item.bandits) || 0), 0),
        districts: new Set(owned.map(item => num(item.region)).filter(Number.isFinite)).size,
        monopoly: (() => {
            const byRegion = new Map();
            for (const territory of room.territoriesState.filter(item => num(item.id) > 0)) {
                const region = num(territory.region); const count = byRegion.get(region) ?? { total: 0, mine: 0 };
                count.total++; if (num(territory.owner) === playerID) count.mine++;
                byRegion.set(region, count);
            }
            return [...byRegion.values()].some(item => item.total > 0 && item.mine === item.total);
        })()
    };
}

function eventMatches(condition, event) {
    for (const [key, expected] of Object.entries(condition)) {
        if (key === "success" || typeof expected === "boolean") {
            if (Boolean(event[key]) !== Boolean(expected)) return false;
            continue;
        }
        if (typeof expected === "string" && !/^\s*(<=|>=|<|>|=)?\s*-?\d+\s*$/.test(expected)) {
            if (event[key] !== expected) return false;
            continue;
        }
        const comparator = parseComparator(expected);
        const actual = Number(event[key]);
        if (!comparator || !Number.isFinite(actual) || !comparator(actual)) return false;
    }
    return true;
}

function validateClaim(room, playerID, card, eventId) {
    const { phase, condition } = card.definition;
    if (phase === "state") {
        if (eventId) {
            const event = room.questState.events.find(item => item.eventId === eventId && num(item.playerID) === playerID && item.phase === "state");
            return Boolean(event && Number(event.seq) > Number(card.issuedAfterSeq ?? 0) && eventMatches(condition, event));
        }
        const facts = stateFacts(room, playerID);
        return eventMatches(condition, facts);
    }
    const event = room.questState.events.find(item => item.eventId === eventId && num(item.playerID) === playerID && item.phase === phase);
    if (!event || Number(event.seq) <= Number(card.issuedAfterSeq ?? 0)) return false;
    if (!eventMatches(condition, event)) return false;
    return true;
}

export async function client_claimQuest(socket, request) {
    request ??= {};
    const playerID = num(getPlayerId(socket)); const roomID = num(request?.roomID);
    return withRoomStateLock(roomID, () => withQuestRoomLock(roomID, async () => {
      try {
        const current = roomsDB.get(roomID);
        if (!current || !(current.playersState ?? []).some(player => num(player.id) === playerID)) return;
        if (!(current.gameSettings?.playingPlayerIDs ?? current.gameSettings?.playerOrder ?? []).map(num).includes(playerID)) return;
        const room = clone(current); const state = room.questState;
        if (!state) return sendToPlayer(playerID, { command: "questResult", roomID, ok: false,
            instanceId: request?.instanceId, requestDeckId: request?.deckId ?? null,
            turnSerial: Number(request?.turnSerial) || 0, text: "В этой комнате нет колоды квестов." });
        ensureQuestTurnTracking(state, room);
        const currentTurnSerial = Number(state.playerTurnSerials[String(playerID)]) || 0;
        const sendResult = (ok, extra = {}) => sendToPlayer(playerID, { command: "questResult", roomID, ok,
            instanceId: request?.instanceId, currentTurnSerial,
            instanceIds: (request?.claims ?? []).map(item => item.instanceId).filter(Boolean),
            requestDeckId: request?.deckId ?? null, deckId: state.deckId,
            turnSerial: Number(request?.turnSerial ?? currentTurnSerial) || currentTurnSerial, ...extra });
        const hand = state?.hands?.[String(playerID)];
        if (request.deckId && request.deckId !== state.deckId) {
            return sendResult(false, { cards: clone(hand ?? []), reason: "staleDeck", text: "Колода квестов обновилась. Откройте актуальные квесты." });
        }
        const claims = Array.isArray(request.claims) ? request.claims
            : [{ instanceId: request.instanceId, eventId: request.eventId ?? null }];
        const uniqueClaims = [...new Map(claims.filter(item => item?.instanceId)
            .map(item => [String(item.instanceId), item])).values()];
        if (!uniqueClaims.length || uniqueClaims.length !== claims.length) return sendResult(false, { text: "Выберите хотя бы один квест." });
        const validated = [];
        for (const claim of uniqueClaims) {
            const index = hand?.findIndex(card => card.instanceId === claim.instanceId) ?? -1;
            if (index < 0) return sendResult(false, { text: "Одна из карточек уже выполнена или не принадлежит вам." });
            const card = hand[index];
            if (!validateClaim(room, playerID, card, claim.eventId)) return sendResult(false, { text: "Сервер не подтвердил выполнение одного из квестов." });
            const evidenceEvent = claim.eventId
                ? state.events.find(item => item.eventId === claim.eventId && num(item.playerID) === playerID)
                : null;
            const turnSerial = Number(evidenceEvent?.turnSerial ?? currentTurnSerial) || 0;
            if (turnSerial < 1 || turnSerial !== Number(request.turnSerial ?? currentTurnSerial)) {
                return sendResult(false, { text: "Квест относится к другому ходу." });
            }
            validated.push({ claim, index, card, turnSerial });
        }
        const awards = [];
        for (const item of validated.sort((a, b) => b.index - a.index)) {
            const [completed] = hand.splice(item.index, 1);
            state.drawPile.push(completed);
            const replacement = state.drawPile.shift();
            if (replacement) {
                replacement.issuedAfterSeq = state.events.at(-1)?.seq ?? 0;
                hand.push(replacement);
            }
            const award = awardGlory(room, playerID, 1, `quest:${completed.questId}`);
            awards.push({ instanceId: completed.instanceId, questId: completed.questId, award,
                questText: completed.definition?.text ?? completed.definition?.name ?? completed.definition?.title ?? null });
        }
        awards.reverse();
        Object.assign(current, { questState: state, playersState: room.playersState, gameState: room.gameState });
        const turnSerial = validated[0].turnSerial;
        sendResult(true, { turnSerial, instanceIds: awards.map(item => item.instanceId), awards, cards: clone(hand), winner: room.gameState.gloryWinner ?? null });
        try {
            for (const item of awards) await sendALL_roomUPD("questScore", { roomID, award: item.award,
                gloryWinner: room.gameState.gloryWinner ?? null, questId: item.questId, questText: item.questText });
        } catch (error) {
            console.error(`[QUEST] Score broadcast failed for room ${roomID}:`, error?.message ?? error);
        }
    } catch (error) {
        console.error("[QUEST] claim failed:", error);
        sendToPlayer(playerID, { command: "questResult", roomID, ok: false, instanceId: request?.instanceId,
            requestDeckId: request?.deckId ?? null, turnSerial: Number(request?.turnSerial) || 0,
            reason: "error", text: "Ошибка проверки квеста." });
      }
    }));
}
