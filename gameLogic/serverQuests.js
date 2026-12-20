// Личные квесты. У вида задания есть questId, у выданной карты instanceId, а у события eventId. Это позволяет
// проверять, что условие выполнено после выдачи карты.
// Для каждого нового экземпляра квеста создаём уникальный идентификатор.
import { randomUUID } from "node:crypto";
import { writeDatabaseObject } from "../serverDatabase.js";
// Задания зависят от карты, а награда меняет общую славу. Личные карты отправляются отдельно от общего счёта.
import { roomsDB, mapsDB, withRoomStateLock } from "../serverMemory.js";
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { awardGlory } from "./glory.js";

// Для сравнения записей квестов возвращает число.
const num = value => Number(value);
// Две одновременные заявки одной комнаты не должны забрать одну и ту же карту из колоды.
const roomLocks = new Map();
// Перед изменением данных возвращает независимую копию переданного значения.
const clone = value => structuredClone(value);

// Перед изменением колоды ждёт предыдущую операцию этой комнаты и возвращает результат своего действия.
async function withQuestRoomLock(roomID, action) {
    // В key используем номер комнаты как число. У каждой комнаты своя очередь работы с колодой.
    const key = num(roomID);
    // В previous берём ожидание последней операции этой комнаты. Для пустой очереди ожидание уже завершено.
    const previous = roomLocks.get(key) ?? Promise.resolve();
    // В release позже запишем функцию, которую вызовем после работы с картами.
    let release;
    // В currentLock оставляем незавершённое ожидание. При его создании функция получает способ завершения resolve и
    // сохраняет его как release.
    const currentLock = new Promise(resolve => { release = resolve; });
    // Когда previous завершится, переданная функция вернёт currentLock. Поэтому новая цепочка chain дождётся также
    // текущей работы.
    const chain = previous.then(() => currentLock);
    // Регистрируем эту цепочку, чтобы следующий запрос дождался нашей операции.
    roomLocks.set(key, chain);
    // Прежде чем менять карты, ждём всех, кто встал в очередь раньше.
    await previous;
    // Выполняем действие и возвращаем его результат. Даже если оно завершится с ошибкой, дальше сработает finally.
    try { return await action(); }
    finally {
        // Сигнализируем следующему запросу, что колода свободна.
        release();
        // Если новых запросов за это время не было, можно удалить очередь этой комнаты.
        if (roomLocks.get(key) === chain) roomLocks.delete(key);
    }
}

// Перед раздачей перемешивает исходный список карт на месте и возвращает его.
function shuffle(items) {
    // На каждую свободную позицию случайно выбираем одну из ещё не распределённых карт.
    for (let i = items.length - 1; i > 0; i--) {
        // j — позиция при обходе, отсчёт начинается с нуля.
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
    }
    // Порядок уже перемешан, по нему игроки получат стартовые задания.
    return items;
}

// При начале игры создаёт колоду и раздаёт карты. Возвращает данные квестов с личными наборами и историей
// событий.
export function createQuestState(room, map) {
    // У каждой карты местности свои задания. Без их описаний начать раздачу нельзя.
    const definitions = Array.isArray(map?.quests) ? map.quests : [];
    if (!definitions.length) throw new Error("В выбранной карте нет колоды квестов.");
    // Число копий каждого задания задаёт частоту, с которой оно встречается в колоде.
    const drawPile = [];
    for (const definition of definitions) {
        const quantity = Math.floor(num(definition.quantity));
        // Ошибочное количество не должно создавать лишние экземпляры при раздаче.
        if (!Number.isFinite(quantity) || quantity < 1 || !definition.condition || !definition.phase) {
            throw new Error(`Некорректное описание квеста ${definition.id ?? "?"}.`);
        }
        // Два задания с одинаковым текстом всё равно являются разными картами со своими номерами.
        for (let i = 0; i < quantity; i++) drawPile.push({ instanceId: randomUUID(), questId: definition.id, definition: clone(definition) });
    }
    shuffle(drawPile);
    // Проводим границу между событиями до раздачи карты и событиями, которые ей можно засчитать.
    for (const card of drawPile) card.issuedAfterSeq = 0;
    // Заранее проверяем, хватит ли заданий на одинаковую руку всем играющим. Наблюдатели карт не получают.
    const players = (room.gameSettings?.playingPlayerIDs ?? room.gameSettings?.playerOrder ?? []).map(num);
    // handSize — число карт квестов на руках у одного игрока.
    const handSize = Math.max(1, Math.floor(num(room.gameSettings?.questHandSize) || 3));
    if (drawPile.length < players.length * handSize) throw new Error("В колоде недостаточно карточек для раздачи.");
    // Отделяем личные карты от остатка колоды. Для проверки заявок начинаем вести счёт ходов каждого игрока.
    const hands = Object.fromEntries(players.map(id => [String(id), drawPile.splice(0, handSize)]));
    const playerTurnSerials = Object.fromEntries(players.map(id => [String(id), 0]));
    return { schemaVersion: 1, deckId: randomUUID(), drawPile, hands, events: [], recaptureWindows: [], playerTurnSerials, claimedTurns: {} };
}

// При подготовке проверки дополняет состояние квестов счётчиками ходов и сведениями о заявках. Значение не
// возвращает.
function ensureQuestTurnTracking(state, room) {
    // Старой партии может не хватать номера раздачи. По нему отличаем её события от заявок по новой колоде.
    state.deckId ??= randomUUID();
    const playerIDs = (room?.gameSettings?.playingPlayerIDs ?? room?.gameSettings?.playerOrder ?? []).map(num);
    // Восстанавливаем отсутствующие личные счётчики, сохраняя известные номера ходов.
    if (!state.playerTurnSerials || typeof state.playerTurnSerials !== "object") {
        state.playerTurnSerials = Object.fromEntries(playerIDs.map(id => [String(id), 1]));
    }
    // При изменении состава добавляем недостающие записи, не сбрасывая историю остальных игроков.
    state.claimedTurns ??= {};
    for (const id of playerIDs) {
        const key = String(id);
        if (!Object.hasOwn(state.playerTurnSerials, key) || !Number.isFinite(Number(state.playerTurnSerials[key]))) state.playerTurnSerials[key] = 1;
    }
}

// При раздаче или обновлении отправляет карты только их владельцу. Значение не возвращает.
export function sendPlayerQuestHand(playerID, roomID) {
    // До конца расстановки игроку ещё рано видеть личные задания.
    const room = roomsDB.get(num(roomID));
    if (room?.gameState?.setup && room.gameState.setup.stage !== "complete") return;
    // На одном устройстве могут быть разные аккаунты. Отправляем карты только через канал их владельца.
    const hand = room?.questState?.hands?.[String(num(playerID))];
    if (hand) {
        ensureQuestTurnTracking(room.questState, room);
        sendToPlayer(num(playerID), { command: "questHand", roomID: num(roomID), cards: clone(hand),
            // Присоединяем номер личного хода получателя, чтобы заявки за разные ходы можно было различить.
            turnSerial: Number(room.questState.playerTurnSerials[String(num(playerID))]) || 0,
            deckId: room.questState.deckId });
    }
}

// Для редактора возвращает открытый список описаний квестов этой карты.
export function publicQuestCatalog(room) {
    // Для выбора задания администратору нужен перечень вариантов, без сведений о руках остальных игроков.
    const definitions = questDefinitionsForRoom(room);
    return definitions.map(quest => ({ id: quest.id, name: quest.name ?? quest.title ?? quest.text ?? `Квест ${quest.id}` }));
}

// При подготовке колоды возвращает определения квестов карты комнаты либо пустой список.
function questDefinitionsForRoom(room) {
    // При поиске квестов возвращает сопоставимое имя карты без расширения файла.
    const normalize = value => String(value).replace(/\.(png|jpg|jpeg|webp)$/i, "").replace(/_map$/i, "")
        .replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    // По карте комнаты определяем набор заданий. Отсутствие карты оставляет список пустым.
    const map = [...mapsDB.values()].find(item => item.name === room?.map || String(item.id) === String(room?.map))
        ?? [...mapsDB.values()].find(item => normalize(item.name) === normalize(room?.map));
    return map?.quests ?? [];
}

// После расстановки заново создаёт колоду квестов для карты комнаты. После завершения не передаёт вызывающему
// коду отдельного результата.
export async function resetQuestDeck(room) {
    // Перед новой раздачей возвращает имя карты без расширения для поиска её записи.
    const normalize = value => String(value).replace(/\.(png|jpg|jpeg|webp)$/i, "").replace(/_map$/i, "")
        .replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    // Новая раздача целиком заменяет предыдущую. У неё будут собственные номера карт и история.
    const map = [...mapsDB.values()].find(item => item.name === room.map || String(item.id) === String(room.map))
        ?? [...mapsDB.values()].find(item => normalize(item.name) === normalize(room.map));
    room.questState = createQuestState(room, map);
}

// При замене карты администратором проверяет права и место карты. Возвращает результат операции в очереди
// комнаты и колоды.
export async function client_adminReplaceQuest(socket, request = {}) {
    // Право заменить чужую карту проверяем по автору подключения в этой комнате.
    const adminID = num(getPlayerId(socket));
    const roomID = num(request.roomID);
    // Ждём очередь комнаты, затем очередь колоды. Первая функция возвращает ожидание второй, а вторая проверяет и
    // меняет карту, после чего сообщает результат.
    return withRoomStateLock(roomID, () => withQuestRoomLock(roomID, async () => {
        // Проверяем, существует ли комната и является ли автор её администратором.
        const room = roomsDB.get(roomID);
        if (!room) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Комната не найдена." });
        if (num(room.adminPlayerID) !== adminID) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Менять квесты может только администратор комнаты." });
        // Нельзя изменить руку до раздачи, во время незавершённой расстановки или после объявления результата.
        if (!room.questState) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "В этой комнате нет колоды квестов." });
        if (room.gameState?.setup && room.gameState.setup.stage !== "complete") return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Дождитесь завершения начальной расстановки." });
        if (room.gameState?.gameResult || room.gameState?.gloryWinner) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Нельзя менять квесты в завершённой игре." });
        // Изменения сначала вносим в копию. Ошибка выбора или записи не должна испортить настоящую руку.
        const targetID = num(request.targetPlayerID);
        const target = room.playersState?.find(player => num(player.id) === targetID);
        // questState — колода, личные карты и история фактов для проверки квестов.
        const questState = clone(room.questState);
        const hand = questState.hands?.[String(targetID)];
        // Номер места относится к выбранному игроку. Не даём заменить несуществующую карту.
        const slot = Number(request.slot);
        if (!target || !Array.isArray(hand) || !Number.isInteger(slot) || slot < 1 || slot > hand.length) {
            return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Игрок или слот квеста не найден." });
        }
        // При пустой колоде обмен невозможен. Если вид задания не задан, берём верхнюю карту.
        if (questState.drawPile?.length) {
            let replacement;
            if (request.questId == null) {
                [replacement] = questState.drawPile.splice(0, 1);
            } else {
                // При ручном выборе проверяем, встречается ли такое задание вообще на этой карте местности.
                const definition = questDefinitionsForRoom(room).find(item => String(item.id) === String(request.questId));
                if (!definition) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Такого квеста нет в колоде этой карты." });
                // Берём подходящий экземпляр из остатка. Если его нет, заменяем верхнюю карту новым экземпляром нужного вида.
                const replacementIndex = questState.drawPile.findIndex(card => String(card.questId) === String(request.questId));
                if (replacementIndex >= 0) [replacement] = questState.drawPile.splice(replacementIndex, 1);
                else {
                    questState.drawPile.shift();
                    // Записываем замену с новым номером экземпляра. Условие копируем из справочника квестов.
                    replacement = { instanceId: randomUUID(), questId: definition.id, definition: clone(definition) };
                }
            }
            // Снятую карту возвращаем вниз колоды. Количество карт на руках не меняется.
            const [removed] = hand.splice(slot - 1, 1, replacement);
            questState.drawPile.push(removed);
        } else {
            return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "В колоде закончились карты для замены." });
        }
        // Сначала сохраняем замену в базе. При отказе игрок продолжит видеть старую руку.
        questState.hands[String(targetID)] = hand;
        const saved = await writeDatabaseObject("rooms", "id", roomID, { questState });
        if (!saved || saved.databaseError) return sendToPlayer(adminID, { command: "adminQuestResult", ok: false, text: "Не удалось сохранить замену квеста." });
        // После подтверждения можно обновить живую партию и показать игроку новую карту.
        room.questState = questState;
        sendPlayerQuestHand(targetID, roomID);
        sendToPlayer(adminID, { command: "adminQuestResult", ok: true, targetPlayerID: targetID, slot, text: "Квест заменён." });
    }));
}

// При игровом событии сохраняет факт с порядковым номером и возвращает запись или null.
export function recordQuestEvent(room, event) {
    // События нужны только партиям с заданиями.
    const state = room?.questState;
    if (!state) return null;
    ensureQuestTurnTracking(state, room);
    // У события есть владелец, личный ход и порядковый номер. По ним проверим, мог ли игрок выполнить карту
    // именно сейчас.
    const playerID = num(event.playerID);
    // turnSerial — порядковый номер личного хода.
    const turnSerial = Number(state.playerTurnSerials[String(playerID)]) || 0;
    const item = { ...clone(event), eventId: randomUUID(), seq: (state.events.at(-1)?.seq ?? 0) + 1,
        turnSerial, deckId: state.deckId };
    // Оставляем последние 50 событий, чтобы история проверки не росла всю партию.
    state.events.push(item);
    if (state.events.length > 50) state.events.splice(0, state.events.length - 50);
    return item;
}

// После действия записывает факт и отправляет его игроку для проверки карт. Возвращает результат операции с
// колодой.
export async function sendQuestEvidence(room, event) {
    // Когда колода свободна, записываем событие и посылаем его владельцу. Результат работы виден в журнале квестов.
    return withQuestRoomLock(room.id, async () => {
        // Предлагаем награду только за событие, которое сервер сможет найти при последующей заявке.
        const record = recordQuestEvent(room, event);
        if (!record) return;
        sendToPlayer(num(record.playerID), { command: "questEvidence", roomID: num(room.id), event: clone(record) });
    });
}

// По завершении фазы готовит факты о состоянии владений для проверки квестов. Возвращает результат операции с
// колодой.
export async function sendStateQuestEvidence(room, completedPhase) {
    // После ожидания колоды готовим проверку квестов на состояние карты. Отдельное значение не нужно.
    return withQuestRoomLock(room.id, async () => {
        // Состояние карты общее, но для задания каждого игрока считаются его владения и армия.
        if (!room?.questState) return;
        // evidence — событие, подтверждающее выполнение квеста.
        const evidence = (room.playersState ?? []).map(player => {
            const playerID = num(player.id);
            return recordQuestEvent(room, { phase: "state", completedPhase, playerID, ...stateFacts(room, playerID) });
        }).filter(Boolean);
        // Участнику отправляем свидетельство по его позиции. Чужое событие не поможет получить личную награду.
        for (const event of evidence) {
            sendToPlayer(num(event.playerID), { command: "questEvidence", roomID: num(room.id), event: clone(event) });
        }
    });
}

// После захвата отмечает возможность вернуть территорию для квеста. Возвращает результат операции с колодой.
export async function noteTerritoryCapture(room, territoryID, previousOwner, newOwner, recaptured = false) {
    // После ожидания колоды обновляем возможность отвоевать потерянную землю. Отдельное значение не нужно.
    return withQuestRoomLock(room.id, async () => {
        // История утраченной земли нужна, чтобы отличить возвращение владения от первого захвата.
        const state = room?.questState;
        if (!state) return;
        state.recaptureWindows ??= [];
        // Если прежний хозяин уже вернул участок, повторно засчитывать этот возврат нельзя.
        const index = state.recaptureWindows.findIndex(item => num(item.territoryID) === num(territoryID) && num(item.playerID) === num(newOwner));
        if (recaptured && index >= 0) state.recaptureWindows.splice(index, 1);
        else if (num(previousOwner) > 0 && num(previousOwner) !== num(newOwner)) {
            // Новая смена владельца открывает отдельную возможность отвоевать землю обратно.
            state.recaptureWindows = state.recaptureWindows.filter(item => !(num(item.territoryID) === num(territoryID) && num(item.playerID) === num(previousOwner)));
            state.recaptureWindows.push({ territoryID: num(territoryID), playerID: num(previousOwner) });
        }
    });
}

// После фазы атак убирает истёкшие возможности обратного захвата. Возвращает результат операции с колодой.
export async function expireRecaptureWindows(room, playerID) {
    // В свою очередь убираем утратившие силу возможности возврата земель игрока. Отдельное значение не нужно.
    return withQuestRoomLock(room.id, async () => {
        // Когда время для возврата вышло, последующее нападение на ту же землю считается обычным захватом.
        if (room?.questState?.recaptureWindows) {
            room.questState.recaptureWindows = room.questState.recaptureWindows.filter(item => num(item.playerID) !== num(playerID));
        }
    });
}

// При чтении числового условия вроде «>=3» возвращает функцию проверки или null, если условие непонятно.
function parseComparator(value) {
    // Простое число требует точного совпадения. В строке дополнительно можно задать границу.
    if (typeof value === "number") return actual => actual === value;
    if (typeof value !== "string") return null;
    // Разбираем знак и число вместе. Ошибочная запись не должна дать награду автоматически.
    const match = value.match(/^\s*(<=|>=|<|>|=)?\s*(-?\d+)\s*$/);
    if (!match) return null;
    // Например, для «>=3» подходят и три, и четыре. При пропущенном знаке нужно точное равенство.
    const op = match[1] || "="; const expected = Number(match[2]);
    return actual => ({ "<": actual < expected, ">": actual > expected, "<=": actual <= expected,
        ">=": actual >= expected, "=": actual === expected })[op];
}

// Для квестов на состояние возвращает число бандитов, число районов и признак владения целым районом.
function stateFacts(room, playerID) {
    // Для личного задания учитываем только земли и фигуры проверяемого владельца.
    const player = room.playersState.find(item => num(item.id) === playerID);
    // owned — владения рассматриваемого игрока.
    const owned = room.territoriesState.filter(item => num(item.owner) === playerID);
    return {
        bandits: owned.reduce((sum, item) => sum + (num(item.bandits) || 0), 0)
            + (Array.isArray(player?.prisoners) ? player.prisoners : []).reduce((sum, item) => sum + (num(item.bandits) || 0), 0),
        districts: new Set(owned.map(item => num(item.region)).filter(Number.isFinite)).size,
        // Сразу при сборе фактов проверяем районы. Внутренняя функция вернёт true, если игрок владеет всеми территориями
        // хотя бы одного района.
        monopoly: (() => {
            // Чтобы засчитать монополию, для каждого района нужно сравнить все его участки с числом своих.
            const byRegion = new Map();
            for (const territory of room.territoriesState.filter(item => num(item.id) > 0)) {
                const region = num(territory.region); const count = byRegion.get(region) ?? { total: 0, mine: 0 };
                count.total++; if (num(territory.owner) === playerID) count.mine++;
                byRegion.set(region, count);
            }
            // Для этого условия достаточно владеть целиком хотя бы одним районом.
            return [...byRegion.values()].some(item => item.total > 0 && item.mine === item.total);
        })()
    };
}

// При проверке карты сравнивает все условия с фактом игры. Возвращает true только при полном совпадении.
function eventMatches(condition, event) {
    // Одно задание может требовать сразу несколько условий. Любое несовпадение отменяет зачёт.
    for (const [key, expected] of Object.entries(condition)) {
        // Для признаков вроде победы важен ответ «да» или «нет».
        if (key === "success" || typeof expected === "boolean") {
            if (Boolean(event[key]) !== Boolean(expected)) return false;
            continue;
        }
        // Текстовые признаки, например тип цели, должны совпасть с событием без подмены числами.
        if (typeof expected === "string" && !/^\s*(<=|>=|<|>|=)?\s*-?\d+\s*$/.test(expected)) {
            if (event[key] !== expected) return false;
            continue;
        }
        // Отсутствующее число или непонятное условие не служит доказательством выполнения.
        const comparator = parseComparator(expected);
        // actual — фактическое значение для сравнения.
        const actual = Number(event[key]);
        if (!comparator || !Number.isFinite(actual) || !comparator(actual)) return false;
    }
    // Все требования одной карты выполнены в проверяемом событии.
    return true;
}

// При заявке проверяет фазу, владельца и давность события относительно выдачи карты. Возвращает признак
// выполнения квеста.
function validateClaim(room, playerID, card, eventId) {
    // Задание на состояние карты и задание на событие хода подтверждаются по-разному.
    const { phase, condition } = card.definition;
    if (phase === "state") {
        // При наличии номера события можно проверить позицию, существовавшую в тот момент.
        if (eventId) {
            const event = room.questState.events.find(item => item.eventId === eventId && num(item.playerID) === playerID && item.phase === "state");
            // Возвращаем true, если событие найдено, произошло после выдачи карты и соответствует всем её требованиям.
            return Boolean(event && Number(event.seq) > Number(card.issuedAfterSeq ?? 0) && eventMatches(condition, event));
        }
        // Иначе оцениваем положение игрока на карте прямо сейчас.
        const facts = stateFacts(room, playerID);
        return eventMatches(condition, facts);
    }
    // Событие должно произойти после выдачи карты. Нельзя предъявить новое задание за старый бой.
    const event = room.questState.events.find(item => item.eventId === eventId && num(item.playerID) === playerID && item.phase === phase);
    if (!event || Number(event.seq) <= Number(card.issuedAfterSeq ?? 0)) return false;
    // Проверяем все требования к событию перед выдачей награды.
    if (!eventMatches(condition, event)) return false;
    return true;
}

// При предъявлении квестов проверяет карты, начисляет славу и выдаёт замену. Возвращает результат
// последовательной обработки в комнате.
export async function client_claimQuest(socket, request) {
    request ??= {};
    // Определяем владельца заявки по соединению. Другой игрок не может предъявить чужую карту.
    const playerID = num(getPlayerId(socket)); const roomID = num(request?.roomID);
    // Сначала ждём очередь комнаты, затем колоды. Внешняя функция возвращает ожидание проверки, внутренняя проверяет
    // заявки и отправляет ответ игроку.
    return withRoomStateLock(roomID, () => withQuestRoomLock(roomID, async () => {
      try {
        // Наблюдатели не участвуют в раздаче. Проверяем участие до изменения личных карт.
        const current = roomsDB.get(roomID);
        if (!current || !(current.playersState ?? []).some(player => num(player.id) === playerID)) return;
        if (!(current.gameSettings?.playingPlayerIDs ?? current.gameSettings?.playerOrder ?? []).map(num).includes(playerID)) return;
        // Работаем с копией, чтобы отказ по одной карте не оставил остальные частично списанными.
        const room = clone(current); const state = room.questState;
        if (!state) return sendToPlayer(playerID, { command: "questResult", roomID, ok: false,
            instanceId: request?.instanceId, requestDeckId: request?.deckId ?? null,
            turnSerial: Number(request?.turnSerial) || 0, text: "В этой комнате нет колоды квестов." });
        ensureQuestTurnTracking(state, room);
        // Указываем текущий ход в ответе, чтобы клиент снял ожидание с нужной заявки.
        const currentTurnSerial = Number(state.playerTurnSerials[String(playerID)]) || 0;
        // В конце проверки отправляет игроку решение по квесту и возвращает признак отправки.
        const sendResult = (ok, extra = {}) => sendToPlayer(playerID, { command: "questResult", roomID, ok,
            instanceId: request?.instanceId, currentTurnSerial,
            instanceIds: (request?.claims ?? []).map(item => item.instanceId).filter(Boolean),
            requestDeckId: request?.deckId ?? null, deckId: state.deckId,
            turnSerial: Number(request?.turnSerial ?? currentTurnSerial) || currentTurnSerial, ...extra });
        // После новой раздачи старые номера недействительны. Восстанавливаем на экране актуальную руку.
        const hand = state?.hands?.[String(playerID)];
        if (request.deckId && request.deckId !== state.deckId) {
            return sendResult(false, { cards: clone(hand ?? []), reason: "staleDeck", text: "Колода квестов обновилась. Откройте актуальные квесты." });
        }
        // В claims собираем предъявленные задания. Если клиент прислал одиночную заявку старого формата, превращаем её в
        // список.
        const claims = Array.isArray(request.claims) ? request.claims
            : [{ instanceId: request.instanceId, eventId: request.eventId ?? null }];
        // Повтор одного номера не должен принести два очка. Пустую или дублированную подборку отклоняем целиком.
        const uniqueClaims = [...new Map(claims.filter(item => item?.instanceId)
            .map(item => [String(item.instanceId), item])).values()];
        if (!uniqueClaims.length || uniqueClaims.length !== claims.length) return sendResult(false, { text: "Выберите хотя бы один квест." });
        // Сначала проверяем всю подборку. До успеха последней проверки карты и очки остаются на месте.
        const validated = [];
        // claim — заявки на проверку выполнения.
        for (const claim of uniqueClaims) {
            // Даже подходящее событие не даёт права предъявить карту, которой уже нет у игрока.
            const index = hand?.findIndex(card => card.instanceId === claim.instanceId) ?? -1;
            if (index < 0) return sendResult(false, { text: "Одна из карточек уже выполнена или не принадлежит вам." });
            const card = hand[index];
            // Сверяем условия с серверной историей, чтобы одного нажатия кнопки было недостаточно для награды.
            if (!validateClaim(room, playerID, card, claim.eventId)) return sendResult(false, { text: "Сервер не подтвердил выполнение одного из квестов." });
            // evidenceEvent — событие, подтверждающее выполнение квеста.
            const evidenceEvent = claim.eventId
                ? state.events.find(item => item.eventId === claim.eventId && num(item.playerID) === playerID)
                : null;
            // Защищаемся от старого окна. Ход события должен совпасть с ходом, за который игрок просит награду.
            const turnSerial = Number(evidenceEvent?.turnSerial ?? currentTurnSerial) || 0;
            if (turnSerial < 1 || turnSerial !== Number(request.turnSerial ?? currentTurnSerial)) {
                return sendResult(false, { text: "Квест относится к другому ходу." });
            }
            // Оставляем исходный номер места, чтобы потом снять проверенные экземпляры с руки.
            validated.push({ claim, index, card, turnSerial });
        }
        // Убираем карты с конца списка. Тогда номера ещё не обработанных карт не сдвинутся.
        const awards = [];
        for (const item of validated.sort((a, b) => b.index - a.index)) {
            const [completed] = hand.splice(item.index, 1);
            // Выполненное задание уходит вниз колоды. На свободное место берём следующую карту.
            state.drawPile.push(completed);
            const replacement = state.drawPile.shift();
            if (replacement) {
                // Новую карту нельзя сразу закрыть тем же событием, за которое её только что выдали.
                replacement.issuedAfterSeq = state.events.at(-1)?.seq ?? 0;
                hand.push(replacement);
            }
            // Каждое засчитанное задание связываем с его наградой, чтобы в ответе были понятны источники славы.
            const award = awardGlory(room, playerID, 1, `quest:${completed.questId}`);
            awards.push({ instanceId: completed.instanceId, questId: completed.questId, award,
                // Для сообщения о выполнении берём текст квеста или запасную подпись, если текста нет.
                questText: completed.definition?.text ?? completed.definition?.name ?? completed.definition?.title ?? null });
        }
        // Возвращаем порядок для показа и применяем всю проверенную подборку к настоящей комнате.
        awards.reverse();
        // После проверки переносим подготовленную колоду, состояние участников и общие данные игры в действующую запись
        // комнаты.
        Object.assign(current, { questState: state, playersState: room.playersState, gameState: room.gameState });
        // Владелец получает обновлённую руку, а остальные узнают об изменении счёта.
        const turnSerial = validated[0].turnSerial;
        sendResult(true, { turnSerial, instanceIds: awards.map(item => item.instanceId), awards, cards: clone(hand), winner: room.gameState.gloryWinner ?? null });
        try {
            for (const item of awards) await sendALL_roomUPD("questScore", { roomID, award: item.award,
                gloryWinner: room.gameState.gloryWinner ?? null, questId: item.questId, questText: item.questText });
        } catch (error) {
            // Ошибка оповещения о славе может произойти уже после зачёта. Отдельная запись помогает отличить её от отказа
            // в проверке.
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
