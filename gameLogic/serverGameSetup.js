// Начало новой партии. Сначала применяем настройки, затем распределяем территории и фигуры. Обычные ходы
// начнутся после расстановки.
// Подключаем обмен сообщениями с игроками из ./serverNetwork.js.
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
// Для старта нужны карта, состав комнаты и правила выдачи квестов. Перед первым ходом также понадобится
// расчёт баланса.
import { roomsDB, activeBattles } from "../serverMemory.js";
import { writeDatabaseObject } from "../serverDatabase.js";
import { sendALL_roomUPD, publicActiveTurn, publicNextGameConfig, roomMembersForRoom } from "./serverLoginRequest.js";
import { mapForRoom, setupTargetsForRoom } from "./serverGameSetupUtils.js";
import { calculatePlayerBalance, makePhaseSnapshot } from "./serverGameLogic.js";
import { resetQuestDeck, sendStateQuestEvidence } from "./serverQuests.js";

// При чтении настроек возвращает число из переданного значения.
const n = value => Number(value);
// Если участник нажмёт дважды, первая расстановка должна успеть закончиться до принятия новой.
const setupRoomLocks = new Set();

// При запуске или расстановке не даёт одновременно менять одну комнату. Возвращает результат действия или
// сообщает, что комната занята.
async function withSetupRoomLock(roomID, playerID, action) {
    // Пока команда занята этой комнатой, второй запрос не получит тот же свободный участок.
    const key = n(roomID);
    if (setupRoomLocks.has(key)) return sendError(playerID, "Идёт обновление расстановки. Повторите действие через секунду.");
    setupRoomLocks.add(key);
    try { return await action(); }
    finally { setupRoomLocks.delete(key); }
}

// При невозможной расстановке объясняет причину отправителю. Значение не возвращает.
function sendError(playerID, text) {
    sendToPlayer(playerID, { command: "battleError", text });
}

// При смене этапа расстановки согласует активного игрока с очередью. Возвращает признак успеха.
function syncSetupTurn(room) {
    // Расстановка идёт по собственной очереди. Согласуем её с обычной очередью, чтобы на экране был выделен
    // нужный игрок.
    const setup = room.gameState?.setup;
    const playerOrder = room.gameSettings?.playerOrder ?? [];
    if (!setup || !playerOrder.length) return false;
    // Игрок должен присутствовать в расписании. Иначе нельзя указать его позицию в ходе.
    const playerIndex = playerOrder.findIndex(id => n(id) === n(setup.activePlayer));
    if (playerIndex < 0) return false;
    setup.playerIndex = playerIndex;
    room.gameState.activePlayer = playerIndex + 1;
    // Теперь обе части состояния указывают на одного игрока.
    return true;
}

// Для показа расстановки возвращает общедоступное состояние комнаты.
function publicRoomState(room) {
    // Меняем вид данных для экрана на копии, чтобы сервер продолжал считать позиции в очереди.
    const gameState = structuredClone(room.gameState);
    const settings = room.gameSettings;
    gameState.activePhase = typeof gameState.activePhase === "number"
        ? settings.phaseOrder[gameState.activePhase] : gameState.activePhase;
    gameState.activePlayer = typeof gameState.activePlayer === "number"
        ? settings.playerOrder[gameState.activePlayer - 1] : gameState.activePlayer;
    // При расстановке право выбора принадлежит участнику текущего шага, даже если обычный ход ещё не начался.
    if (gameState.setup && gameState.setup.stage !== "complete") {
        // setupPlayerID — игрок, ставящий очередную фигуру.
        const setupPlayerID = n(gameState.setup.activePlayer);
        // playerIndex — индекс игрока в списке, начиная с нуля.
        const playerIndex = settings.playerOrder.findIndex(id => n(id) === setupPlayerID);
        if (playerIndex >= 0) {
            gameState.setup.playerIndex = playerIndex;
            gameState.activePlayer = setupPlayerID;
        }
        gameState.setup.targets = setupTargetsForRoom(room, setupPlayerID);
    }
    // Для восстановления поля нужны правила комнаты, этап расстановки, игроки и все занятые участки.
    return {
        roomID: room.id,
        roomName: room.name,
        roomMap: room.map,
        maxPlayers: Number(room.maxPlayers) || 4,
        hasPassword: Boolean(room.passwordHash),
        nextGameConfig: publicNextGameConfig(settings.nextGameConfig),
        adminPlayerID: room.adminPlayerID ?? null,
        gameState,
        gameSettings: settings,
        playersState: room.playersState,
        roomMembers: room.roomMembers ?? room.playersState,
        territoriesState: room.territoriesState,
        activeTurn: publicActiveTurn(room.activeTurn),
        activeBattle: null
    };
}

// После шага обновляет память и рассылает расстановку. В начале и конце сохраняет её в базу. При успехе
// возвращает true.
async function persistAndBroadcast(room, playerID, resetBattle = false, setupDelta = null) {
    // Новое положение фигур связано с текущим этапом и остатками у игроков. Готовим их к записи вместе.
    const values = {
        name: room.name,
        map: room.map,
        maxPlayers: room.maxPlayers,
        passwordHash: room.passwordHash ?? null,
        gameState: room.gameState,
        playersState: room.playersState,
        territoriesState: room.territoriesState,
        activeTurn: room.activeTurn,
        gameSettings: room.gameSettings,
        // Добавляем к записи состояние квестов только после того, как оно появилось.
        ...(room.questState != null ? { questState: room.questState } : {})
    };
    // В базу пишем начало и конец расстановки. Промежуточные шаги остаются в памяти комнаты.
    const setupComplete = !room.gameState?.setup && room.gameState?.activePhase !== "setup";
    const shouldSave = resetBattle || setupComplete;
    if (shouldSave) {
        // Если обязательная запись не прошла, уведомляем инициатора до объявления нового положения остальным.
        const saved = await writeDatabaseObject("rooms", "id", room.id, values);
        if (!saved || saved.databaseError) {
            console.error(`[GAME SETUP] Failed to save new game state for room ${room.id}:`, saved?.databaseError ?? "No room row returned");
            return sendError(playerID, `Не удалось сохранить состояние игры: ${saved?.databaseError ?? "строка комнаты не найдена в базе"}`);
        }
    }
    Object.assign(room, values);
    roomsDB.set(n(room.id), room);
    // Старый бой не должен перекрыть новую партию. При одиночной расстановке достаточно сообщить, что изменилось.
    if (resetBattle) activeBattles.delete(n(room.id));
    if (setupDelta) await sendALL_roomUPD("initialSetup", setupDelta);
    else await sendALL_roomUPD("initialSetup", { roomID: room.id, roomState: publicRoomState(room) });
    // После последней фигуры можно разослать задания. Каждую руку получает только её хозяин.
    if (setupComplete) {
        for (const playerID of Object.keys(room.questState?.hands ?? {})) {
            const { sendPlayerQuestHand } = await import("./serverQuests.js");
            sendPlayerQuestHand(playerID, room.id);
        }
    }
    // Вызывающий код может продолжить переход к первой фазе.
    return true;
}

// При случайной раздаче выбирает район и свободную территорию, помечает её занятой. Возвращает оба номера либо
// null.
function drawFreeTerritory(byRegion, used, regionOrder = null) {
    // Сначала выбираем район, где ещё есть свободная земля. Полностью занятые районы пропускаем.
    const availableRegions = (regionOrder ?? [...byRegion.keys()])
        .filter(region => (byRegion.get(region) ?? []).some(id => !used.has(id)));
    // Если свободных районов больше нет, вызывающая функция сможет сообщить о нехватке земли.
    if (!availableRegions.length) return null;
    // В region запоминаем случайный район из доступных. Умножаем дробь от 0 до 1 на длину списка и отбрасываем
    // дробную часть, чтобы получить индекс.
    const region = availableRegions[Math.floor(Math.random() * availableRegions.length)];
    // Выбираем место только среди свободных участков выпавшего района.
    const territoryIDs = (byRegion.get(region) ?? []).filter(id => !used.has(id));
    // В territoryID записываем номер одной из свободных территорий выбранного района. Индекс выбираем от нуля до
    // длины списка минус один.
    const territoryID = territoryIDs[Math.floor(Math.random() * territoryIDs.length)];
    used.add(territoryID);
    // Сохраняем обе части выбора для отчёта о начальной расстановке.
    return { region, territoryID };
}

// Перед случайной раздачей возвращает перемешанную копию списка.
function shuffle(values) {
    // Перемешиваем копию очереди. Сохранённый ручной порядок в настройках остаётся прежним.
    const result = [...values];
    // Каждое ещё не распределённое место имеет шанс оказаться в конце оставшейся части списка.
    for (let index = result.length - 1; index > 0; index -= 1) {
        // Для обмена берём случайное место от нуля до index включительно. Прибавляем один, чтобы текущий элемент тоже
        // мог остаться на месте.
        const other = Math.floor(Math.random() * (index + 1));
        // Одновременно меняем два элемента местами, чтобы при первой записи не потерять значение второго.
        [result[index], result[other]] = [result[other], result[index]];
    }
    // Полученный порядок можно использовать для этой раздачи.
    return result;
}

// По команде новой игры защищает комнату от одновременного запуска и возвращает результат подготовки.
export async function client_startNewGame(socket, requestData = {}) {
    // Запуск и ручная расстановка используют одну очередь. Две начальные карты не должны затереть друг друга.
    const playerID = n(getPlayerId(socket));
    return withSetupRoomLock(requestData.roomID, playerID, () => startNewGame(socket, requestData));
}

// После проверки администратора создаёт новую партию, расставляет полицию и готовит первый ход. Возвращает
// результат сохранения или сообщения об ошибке.
async function startNewGame(socket, requestData = {}) {
    // Начать игру может администратор, состоящий в этой комнате.
    const playerID = n(getPlayerId(socket));
    const currentRoom = roomsDB.get(n(requestData.roomID));
    if (!currentRoom) return sendError(playerID, "Комната не найдена.");
    if (n(currentRoom.adminPlayerID) !== playerID) return sendError(playerID, "Только администратор комнаты может начать новую игру.");
    if (!(currentRoom.playersState ?? []).some(player => n(player.id) === playerID)) return sendError(playerID, "Вы не состоите в этой комнате.");
    // Проверяем и готовим новую партию на копии. При ошибке исходная комната должна остаться доступной.
    const room = structuredClone(currentRoom);

    // Именно сейчас вступают в силу настройки, отложенные во время предыдущей партии.
    if (room.gameSettings?.nextGameConfig) {
        const pending = room.gameSettings.nextGameConfig;
        room.name = pending.name;
        room.map = pending.map;
        room.maxPlayers = pending.maxPlayers;
        room.passwordHash = pending.passwordHash ?? null;
        room.gameSettings = structuredClone(pending.gameSettings);
    }

    room.roomMembers = roomMembersForRoom(room);
    room.playersState = room.roomMembers;

    // В старой комнате некоторых чисел ещё может не быть. Дополняем правила до расчёта стартовых ресурсов.
    const settings = room.gameSettings ?? {};
    for (const [key, fallback] of Object.entries({ initialBandits: 20, startingMoney: 1000, policeDepartments: 3, policeBandits: 15,
        policeRaid: 4, policeDefeatLimit: 8, gloryToWin: 10, questHandSize: 3, policeStationGlory: 2, policeDepartmentGlory: 3 })) {
        if (settings[key] == null || !Number.isFinite(Number(settings[key]))) settings[key] = fallback;
    }
    settings.playerOrderMode ??= "manual";
    settings.playingPlayerIDs ??= (room.playersState ?? []).map(player => n(player.id));
    settings.startingTerritoryMode ??= "random";
    settings.policeDepartmentsMode ??= "auto";
    // Проверяем, что способ появления нового участка после захвата департамента входит в список правил игры.
    if (!["none", "random_territory", "same_district_other_territory", "replace_on_territory"].includes(settings.policeDepartmentCaptureRule)) settings.policeDepartmentCaptureRule = "none";
    settings.policeRaidMode ??= "auto";
    settings.policeDefeatLimitMode ??= "auto";
    // При отсутствии настроенного порядка начинаем с баланса, затем идут движение, атака, полиция и наём.
    settings.phaseOrder ??= ["balance", "move", "attack", "police", "hire"];
    // Задаём обычные ставки. Содержание бандита и генерала списывает деньги, монополия и территория приносят доход.
    // Сохранённые цены комнаты имеют приоритет.
    settings.prices = { banditsPrice: -20, generalsPrice: -40, monopolyPrice: 100, territoriesPrice: 50,
        ...(settings.prices ?? {}) };
    // Для каждой цены проверяем, можно ли использовать её в расчёте доходов и расходов.
    for (const [key, fallback] of Object.entries({ banditsPrice: -20, generalsPrice: -40, monopolyPrice: 100, territoriesPrice: 50 })) {
        if (!Number.isFinite(Number(settings.prices[key]))) settings.prices[key] = fallback;
    }
    // Неизвестная или повторная фаза нарушила бы переходы между действиями, поэтому проверяем расписание до
    // старта.
    const allowedPhases = ["balance", "move", "attack", "police", "hire"];
    // Проверяем, что список этапов имеет нужную длину и содержит все разрешённые фазы без повторов.
    if (!Array.isArray(settings.phaseOrder) || settings.phaseOrder.length !== allowedPhases.length
        || new Set(settings.phaseOrder).size !== allowedPhases.length
        || allowedPhases.some(phase => !settings.phaseOrder.includes(phase))) {
        return sendError(playerID, "Проверьте порядок фаз: каждая фаза должна встречаться ровно один раз.");
    }
    // Отделяем всех участников комнаты от тех, кто действительно будет ходить. Зрителям не раздаём стартовые
    // земли.
    const roomPlayerOrder = (settings.roomPlayerOrder ?? (room.playersState ?? []).map(player => n(player.id))).map(n);
    // playingPlayerIDs — номера игроков, допущенных к партии.
    const playingPlayerIDs = new Set((settings.playingPlayerIDs ?? settings.playerOrder ?? roomPlayerOrder).map(n));
    const activeRoomPlayerOrder = roomPlayerOrder.filter(id => playingPlayerIDs.has(id));
    // Очередь может быть задана администратором или получена жеребьёвкой. Сверяем её с составом партии.
    const playerOrder = settings.playerOrderMode === "random" ? shuffle(activeRoomPlayerOrder) : activeRoomPlayerOrder;
    // playersByID — поиск записи по номеру игрока.
    const playersByID = new Map((room.playersState ?? []).map(player => [n(player.id), player]));
    // В очереди должно быть ровно по одному месту на игрока. Если убрать повторы через Set, длина правильной очереди
    // останется прежней.
    if (roomPlayerOrder.length !== playersByID.size || new Set(roomPlayerOrder).size !== roomPlayerOrder.length
        || roomPlayerOrder.some(id => !playersByID.has(id)) || [...playingPlayerIDs].some(id => !roomPlayerOrder.includes(id))) {
        return sendError(playerID, "Очередь должна содержать всех участников комнаты ровно один раз.");
    }
    // Для игры нужны разные соперники. Дубликат одной учётной записи не заменяет второго игрока.
    if (playingPlayerIDs.size < 2 || new Set(playerOrder).size !== playerOrder.length
        || playerOrder.some(id => !playersByID.has(id))) {
        return sendError(playerID, "Для начала игры проверьте очередь игроков в настройках комнаты.");
    }
    // Вместимость комнаты ограничивает число играющих на старте.
    if (playingPlayerIDs.size > Number(room.maxPlayers)) return sendError(playerID, "Выбрано больше играющих, чем разрешает настройка комнаты.");
    settings.roomPlayerOrder = roomPlayerOrder;
    settings.playerOrder = playerOrder.filter(id => playingPlayerIDs.has(id));
    settings.playingPlayerIDs = [...settings.playerOrder];
    settings.initialPlayerCount = playingPlayerIDs.size;
    settings.initialRoomPlayerCount = playersByID.size;
    // При автоматическом расчёте на троих облава начинается при напряжении 5, то есть дважды три минус один.
    if (settings.policeRaidMode === "auto") settings.policeRaid = (2 * settings.initialPlayerCount) - 1;
    // Каждому участнику в автоматическом режиме соответствует один стартовый департамент на карте.
    if (settings.policeDepartmentsMode === "auto") settings.policeDepartments = settings.initialPlayerCount;
    // Предел полицейских объектов для поражения на троих равен восьми. В дальнейшем он зависит от исходного
    // состава.
    if (settings.policeDefeatLimitMode === "auto") settings.policeDefeatLimit = (3 * settings.initialPlayerCount) - 1;

    // Без схемы участков нельзя выбрать ни стартовые места, ни районы полиции.
    const map = mapForRoom(room);
    const mapTerritories = (map?.territories ?? []).filter(territory => n(territory.id) > 0);
    if (!map || !mapTerritories.length) return sendError(playerID, "Не найдены территории выбранной карты.");
    // Каждому заданию нужны корректные условия и количество экземпляров до раздачи.
    const questDefinitions = Array.isArray(map.quests) ? map.quests : [];
    if (!questDefinitions.length || questDefinitions.some(quest => !Number.isInteger(n(quest.quantity))
        || n(quest.quantity) < 1 || !quest.condition || !quest.phase)) {
        return sendError(playerID, "Проверьте колоду квестов выбранной карты: найдены пустые или некорректные карточки.");
    }
    // Считаем все копии, поскольку одну и ту же карту нельзя одновременно выдать двум игрокам.
    const questCardCount = questDefinitions.reduce((total, quest) => total + n(quest.quantity), 0);
    // Для раздачи умножаем число участников на размер руки, минимум одна карта на игрока. При нехватке квестов
    // запуск останавливается.
    if (questCardCount < playingPlayerIDs.size * Math.max(1, Math.floor(n(settings.questHandSize) || 3))) {
        return sendError(playerID, "В колоде карты недостаточно квестов для выбранного размера стартовой руки.");
    }
    // Собираем участки по районам для жеребьёвки. Проверяем номера до использования в таблице владений.
    const byRegion = new Map();
    for (const territory of mapTerritories) {
        const region = n(territory.region);
        const territoryID = n(territory.id);
        // Номер района должен быть целым числом от 1 до 9 включительно.
        if (!Number.isInteger(region) || region < 1 || region > 9
            // У номера территории отбрасываем последнюю цифру и сверяем оставшиеся цифры с районом. Например, территория 34
            // должна быть в районе 3.
            || !Number.isInteger(territoryID) || Math.floor(territoryID / 10) !== region
            // Последняя цифра номера — место в районе. Разрешены значения от 1 до 9, ноль не подходит.
            || territoryID % 10 < 1 || territoryID % 10 > 9) {
            return sendError(playerID, "Проверьте карту: ID территории должен содержать номер района и номер территории от 1 до 9.");
        }
        // Внутри района упорядочиваем участки, чтобы результаты выбора можно было проверить по схеме.
        if (!byRegion.has(region)) byRegion.set(region, []);
        byRegion.get(region).push(territoryID);
    }
    for (const ids of byRegion.values()) ids.sort((a, b) => a - b);
    // Одинаковый номер у двух участков привёл бы к записи двух гарнизонов в одно место.
    if (new Set(mapTerritories.map(item => n(item.id))).size !== mapTerritories.length) {
        return sendError(playerID, "Проверьте карту: ID территорий должны быть уникальными.");
    }

    // Отдельно определяем, сколько людей получает игрок и сколько охраны ставит полиция.
    const initialBandits = Math.floor(n(settings.initialBandits));
    // policeBandits — размер гарнизона полицейского участка.
    const policeBandits = Math.floor(n(settings.policeBandits));
    // departmentCount — число департаментов для расстановки.
    const departmentCount = Math.floor(n(settings.policeDepartments));
    // До выдачи денег и карт проверяем пороги полиции и размер стартовой руки.
    const startingMoney = n(settings.startingMoney);
    // policeRaid — напряжение, при котором начнётся рейд.
    const policeRaid = Math.floor(n(settings.policeRaid));
    // policeDefeatLimit — предел числа объектов полиции для общего поражения.
    const policeDefeatLimit = Math.floor(n(settings.policeDefeatLimit));
    // questHandSize — число карт квестов на руках у одного игрока.
    const questHandSize = Math.floor(n(settings.questHandSize));
    // Проверяем, можно ли использовать как числа начальные отряды игроков, гарнизон полиции и количество
    // департаментов.
    if (!Number.isFinite(initialBandits) || !Number.isFinite(policeBandits) || !Number.isFinite(departmentCount)
        // На старте нужен хотя бы один бандит у игрока и в гарнизоне. Деньги и число департаментов не могут быть
        // отрицательными.
        || initialBandits < 1 || policeBandits < 1 || departmentCount < 0 || startingMoney < 0
        // Проверяем начальные деньги и порог рейда. Он должен быть не меньше единицы.
        || !Number.isFinite(startingMoney) || !Number.isFinite(policeRaid) || policeRaid < 1
        // Предел объектов полиции для общего поражения тоже должен быть числом от единицы.
        || !Number.isFinite(policeDefeatLimit) || policeDefeatLimit < 1
        // Игроку можно выдать от одной до десяти карт квестов. Нарушение любого из этих условий прерывает запуск.
        || !Number.isFinite(questHandSize) || questHandSize < 1 || questHandSize > 10) {
        return sendError(playerID, "Проверьте стартовые ресурсы, параметры полиции и размер стартовой руки квестов.");
    }
    // Каждый департамент и каждый игрок займут отдельный участок. Земли должно хватить всем.
    if (departmentCount + playingPlayerIDs.size > mapTerritories.length) {
        return sendError(playerID, "На карте недостаточно территорий для полицейских департаментов и стартовых позиций игроков.");
    }

    // Создаём чистую карту без старых владений. Занятые в жеребьёвке номера повторно не выдаём.
    const used = new Set();
    const territories = mapTerritories.map(territory => ({
        id: n(territory.id), owner: 0, region: n(territory.region), bandits: 0, activeBandits: 0
    }));
    // Случайный порядок районов помогает распределить департаменты по разным частям карты.
    const territoryByID = new Map(territories.map(territory => [territory.id, territory]));
    // departmentRegionOrder — очерёдность районов для размещения департаментов.
    const departmentRegionOrder = shuffle([...byRegion.keys()]);
    const departmentRolls = [];
    // Сначала стараемся поставить по одному департаменту в район. Дополнительные получают оставшиеся места.
    for (let index = 0; index < departmentCount; index += 1) {
        // firstPassRegion — район первого прохода расстановки.
        const firstPassRegion = index < departmentRegionOrder.length ? [departmentRegionOrder[index]] : null;
        const placement = drawFreeTerritory(byRegion, used, firstPassRegion);
        if (!placement) return sendError(playerID, "Не хватает свободных территорий для расстановки полицейских департаментов.");
        // В выбранной точке начнёт игру полиция. Участок больше не может выпасть кому-то из игроков.
        const territory = territoryByID.get(placement.territoryID);
        territory.owner = -2;
        // У департамента на старте вдвое больше бандитов, чем у обычного полицейского участка.
        territory.bandits = policeBandits * 2;
        territory.activeBandits = territory.bandits;
        // Запоминаем результаты жеребьёвки. Последняя цифра номера территории даёт её место внутри района.
        departmentRolls.push({ districtRoll: placement.region, territoryRoll: placement.territoryID % 10,
            territoryID: placement.territoryID });
    }

    // Для журнала раздачи запоминаем, кому достались стартовые участки.
    const rolls = [];
    const activePlayerOrder = playerOrder.filter(id => playingPlayerIDs.has(id));
    // При ручном выборе оставляем землю свободной до щелчка игрока. При жеребьёвке выдаём участки по очереди.
    if (settings.startingTerritoryMode !== "playerChoice") for (const id of activePlayerOrder) {
        const placement = drawFreeTerritory(byRegion, used);
        if (!placement) return sendError(playerID, "Не хватает свободных территорий для стартовых позиций игроков.");
        // Владелец и его первый бандит появляются вместе. Повторно разыграть это место нельзя.
        const territory = territoryByID.get(placement.territoryID);
        territory.owner = id;
        territory.bandits = 1;
        territory.activeBandits = 1;
        // Для игрока сохраняем район, последнюю цифру номера как бросок внутри района и сам полный номер территории.
        rolls.push({ playerID: id, districtRoll: placement.region, territoryRoll: placement.territoryID % 10, territoryID: placement.territoryID });
    }

    // Участники сохраняют имена и номера. Армии и ресурсы собираем заново по правилам новой партии.
    const playersState = activePlayerOrder.map(id => {
        const source = structuredClone(playersByID.get(id));
        source.life = 3;
        source.money = startingMoney;
        source.boss = { pos: null, active: true };
        source.generals = [];
        source.prisoners = [];
        delete source.prisonSlot;
        // Создаём стартовый баланс. Деньги и бандитов берём из настроек, изменение денег за следующий ход пока нулевое.
        source.balance = { playerMoney: startingMoney, playerMoneyNextMove: 0, playerBandits: initialBandits,
            playerGenerals: 0, playerMonopoly: 0, playerTerritories: 1 };
        source.banditsHire = 0;
        source.gloryPoints = 0;
        // Получаем стартовую карточку без истории прошлой игры.
        return source;
    });

    // Для каждого номера игрока возвращаем пару из номера и остатка бандитов. В remainingBandits собираем из пар
    // таблицу для расстановки.
    const remainingBandits = Object.fromEntries(playerOrder.map(id => [id, playingPlayerIDs.has(id) ? initialBandits - 1 : 0]));
    // Первый выбирающий землю и первый размещающий остаток бандитов могут различаться.
    const firstBanditPlayer = playerOrder.find(id => playingPlayerIDs.has(id) && remainingBandits[id] > 0);
    const chooseStartingTerritories = settings.startingTerritoryMode === "playerChoice";
    // firstPlayingPlayer — участник, который начнёт игру.
    const firstPlayingPlayer = playerOrder.find(id => playingPlayerIDs.has(id));
    // Сохраняем этап, очередь и ещё не выставленные силы, чтобы каждый экран знал, от кого ждать щелчка.
    const setup = {
        stage: chooseStartingTerritories ? "territories" : firstBanditPlayer ? "bandits" : "generals",
        activePlayer: chooseStartingTerritories ? firstPlayingPlayer : firstBanditPlayer ?? firstPlayingPlayer,
        playerIndex: chooseStartingTerritories ? playerOrder.indexOf(firstPlayingPlayer) : firstBanditPlayer ? playerOrder.indexOf(firstBanditPlayer) : playerOrder.indexOf(firstPlayingPlayer),
        initialBandits,
        remainingBandits,
        departmentRolls,
        startingRolls: rolls,
    };
    room.gameSettings = settings;
    room.territoriesState = territories;
    room.playersState = playersState;
    // Начинаем первый круг с расстановки. Место игрока из списка переводим в порядковый номер, прибавив единицу.
    room.gameState = { turnNumber: 1, activePhase: "setup", activePlayer: setup.playerIndex + 1, policeLevel: 0, setup,
        // Если есть ожидающие приглашения, переносим их в новую партию, чтобы не потерять при сбросе.
        ...(room.gameState?.pendingInvites?.length ? { pendingInvites: room.gameState.pendingInvites } : {}) };
    // Очищаем историю действий прежней партии и сбрасываем счётчики атак, влияющих на полицию.
    room.activeTurn = { hire: [], move: [], attack: [], balance: [], attackOccurred: false, policeEscalationAttackCount: 0, policeAttackOccurred: false };
    room.questState = null;
    // Делаем новую партию общей для комнаты и снимаем блокировку от предыдущего боя.
    return persistAndBroadcast(room, playerID, true);
}

// При выборе стартовой позиции ставит шаг расстановки под защиту от повторного запроса и возвращает результат
// шага.
export async function client_setupPlacement(socket, requestData = {}) {
    // При двух быстрых щелчках за один шаг должна появиться только одна фигура.
    const playerID = n(getPlayerId(socket));
    return withSetupRoomLock(requestData.roomID, playerID, () => setupPlacement(socket, requestData));
}

// При каждом размещении проверяет игрока и цель, меняет карту и очередь. В конце начинает обычную игру. При
// успехе возвращает true.
async function setupPlacement(socket, requestData = {}) {
    // Проверяем последнюю версию комнаты. Опоздавший выбор после начала обычной игры уже недействителен.
    const playerID = n(getPlayerId(socket));
    const currentRoom = roomsDB.get(n(requestData.roomID));
    if (!currentRoom) return sendError(playerID, "Комната не найдена.");
    const room = structuredClone(currentRoom);
    const setup = room.gameState?.setup;
    if (room.gameState?.activePhase !== "setup" || !setup || setup.stage === "complete") {
        return sendError(playerID, "Стартовая расстановка уже завершена.");
    }
    syncSetupTurn(room);
    // Даже на общем устройстве расставлять людей вправе только участник, чья сейчас очередь.
    if (n(setup.activePlayer) !== playerID) return sendError(playerID, "Сейчас очередь другого игрока.");

    // На сервере заново вычисляем допустимые места. Подсветка на устройстве могла устареть.
    const targetID = n(requestData.territoryID);
    const targets = setupTargetsForRoom(room, playerID);
    if (!targets.includes(targetID)) return sendError(playerID, "Выберите одну из подсвеченных территорий.");
    // При передаче выбора учитываем только тех, кто играет. Наблюдатели не задерживают очередь.
    const activePlayers = (room.gameSettings.playingPlayerIDs ?? room.gameSettings.playerOrder).map(n);
    // При расстановке ищет следующего участника от startIndex до конца списка. Возвращает его индекс или −1, если
    // дальше никто не подходит.
    const findNextActive = startIndex => {
        // order — последовательность для определения очереди.
        const order = room.gameSettings.playerOrder;
        // Начинаем с запрошенного места, минимум с нуля. Сдвигаем index на одно место за шаг до конца очереди.
        for (let index = Math.max(0, startIndex); index < order.length; index += 1) {
            // Если участник с таким номером допущен к игре, возвращаем его место в списке.
            if (activePlayers.includes(n(order[index]))) return index;
        }
        // Возвращаем −1 как знак того, что от начального места до конца очереди подходящего участника нет.
        return -1;
    };
    // Сохраняем ссылку на выбранный участок. Баланс понадобится только при переходе к первому ходу.
    const territory = room.territoriesState.find(item => n(item.id) === targetID);
    // startingBalance — деньги игрока в начале партии.
    let startingBalance = null;
    // Выбор своей первой земли сразу занимает её одним бандитом.
    if (setup.stage === "territories") {
        territory.owner = playerID;
        territory.bandits = 1;
        territory.activeBandits = 1;
        // После последнего выбора земли переходим к тем, кому ещё нужно расставить оставшихся бандитов.
        const nextIndex = findNextActive(setup.playerIndex + 1);
        if (nextIndex < 0) {
            const nextBanditPlayer = room.gameSettings.playerOrder.find(id => activePlayers.includes(n(id)) && setup.remainingBandits[n(id)] > 0);
            setup.stage = nextBanditPlayer ? "bandits" : "generals";
            setup.playerIndex = nextBanditPlayer
                ? room.gameSettings.playerOrder.findIndex(id => n(id) === n(nextBanditPlayer)) : findNextActive(0);
            setup.activePlayer = n(nextBanditPlayer ?? activePlayers[0]);
        // Пока землю получили не все, очередь остаётся на первом этапе.
        } else {
            setup.playerIndex = nextIndex;
            setup.activePlayer = n(room.gameSettings.playerOrder[nextIndex]);
        }
    // Каждая поставленная фигура уменьшает личный запас. Свободный соседний участок переходит этому игроку.
    } else if (setup.stage === "bandits") {
        territory.owner = playerID;
        territory.bandits = (n(territory.bandits) || 0) + 1;
        territory.activeBandits = territory.bandits;
        setup.remainingBandits[playerID] -= 1;
        // По кругу ищем того, у кого остались бандиты. Проверить всю очередь достаточно один раз.
        let nextPlayerIndex = setup.playerIndex;
        // attempts — номер попытки при ограниченном переборе.
        for (let attempts = 0; attempts < room.gameSettings.playerOrder.length; attempts += 1) {
            nextPlayerIndex = (nextPlayerIndex + 1) % room.gameSettings.playerOrder.length;
            const nextID = n(room.gameSettings.playerOrder[nextPlayerIndex]);
            if (activePlayers.includes(nextID) && setup.remainingBandits[nextID] > 0) {
                setup.activePlayer = nextID;
                setup.playerIndex = nextPlayerIndex;
                break;
            }
        }
        // Когда запасы у всех исчерпаны, можно ставить генералов.
        if (Object.values(setup.remainingBandits).every(value => value <= 0)) {
            setup.stage = "generals";
            setup.playerIndex = findNextActive(0);
            // По месту в очереди находим номер следующего игрока расстановки и сохраняем как число.
            setup.activePlayer = n(room.gameSettings.playerOrder[setup.playerIndex]);
        // Если остальные закончили, оставшийся участник может ставить людей несколько раз подряд.
        } else if (setup.activePlayer === playerID) {
            const nextBanditPlayer = room.gameSettings.playerOrder.find(id => activePlayers.includes(n(id)) && setup.remainingBandits[n(id)] > 0);
            if (nextBanditPlayer) {
                setup.playerIndex = room.gameSettings.playerOrder.findIndex(id => n(id) === n(nextBanditPlayer));
                setup.activePlayer = n(nextBanditPlayer);
            }
        }
    // Генерал появляется в личной карточке на выбранной своей земле.
    } else if (setup.stage === "generals") {
        const player = room.playersState.find(item => n(item.id) === playerID);
        // Создаём первого генерала игрока и сразу ставим его на выбранную территорию как активную фигуру.
        player.generals = [{ id: `${playerID}:general:1`, pos: targetID, active: true }];
        // После последнего генерала начинается отдельный круг выбора места для боссов.
        const nextIndex = findNextActive(setup.playerIndex + 1);
        if (nextIndex < 0) {
            setup.stage = "bosses";
            setup.playerIndex = findNextActive(0);
        } else {
            setup.playerIndex = nextIndex;
        }
        // По новому индексу выбираем из очереди номер участника, который теперь ставит фигуру.
        setup.activePlayer = n(room.gameSettings.playerOrder[setup.playerIndex]);
        room.gameState.activePlayer = setup.playerIndex + 1;
    // У босса своя позиция. По ней игра определит, где он может сражаться и нанимать.
    } else if (setup.stage === "bosses") {
        const player = room.playersState.find(item => n(item.id) === playerID);
        player.boss = { pos: targetID, active: true };
        // Последний размещённый босс завершает подготовку. Возвращаемся к началу игрового расписания.
        const nextIndex = findNextActive(setup.playerIndex + 1);
        if (nextIndex < 0) {
            setup.stage = "complete";
            delete room.gameState.setup;
            room.gameState.turnNumber = 1;
            room.gameState.activePlayer = room.gameSettings.playerOrder.findIndex(id => n(id) === n(activePlayers[0])) + 1;
            room.gameState.activePhase = 0;
            // При старте с баланса сразу рассчитываем деньги первого игрока. В другой фазе оставляем выданную сумму.
            const firstPlayerID = n(activePlayers[0]);
            // firstPlayer — участник, который начнёт игру.
            const firstPlayer = room.playersState.find(item => n(item.id) === firstPlayerID);
            startingBalance = room.gameSettings.phaseOrder[0] === "balance"
                ? calculatePlayerBalance(room, firstPlayerID) : structuredClone(firstPlayer.balance);
            firstPlayer.balance = startingBalance;
            // Если первым идёт движение или наём, администратору сразу нужна возможность отмены с начала фазы.
            const firstPhase = room.gameSettings.phaseOrder[0];
            if (["move", "hire"].includes(firstPhase)) {
                room.activeTurn.phaseStartSnapshot = makePhaseSnapshot(room, firstPhase, firstPlayerID);
            }
        // Если боссов расставили ещё не все, выбор переходит следующему участнику.
        } else {
            setup.playerIndex = nextIndex;
            setup.activePlayer = n(room.gameSettings.playerOrder[nextIndex]);
            room.gameState.activePlayer = setup.playerIndex + 1;
        }
    }

    // Во время подготовки сверяем, что очередь на экране совпадёт с игроком, от которого ждём фигуру.
    if (room.gameState.activePhase === "setup") syncSetupTurn(room);
    const activePlayer = typeof room.gameState.activePlayer === "number"
        ? Number(room.gameSettings.playerOrder[room.gameState.activePlayer - 1]) : Number(room.gameState.activePlayer);
    // Нужны данные того, кто только что поставил фигуру, и того, кто будет выбирать дальше.
    const player = room.playersState.find(item => n(item.id) === playerID);
    const updatedPlayers = [...room.playersState];
    // Для обновления поля участникам достаточно сведений об этом участке, игроках и новом шаге подготовки.
    const setupDelta = {
        roomID: room.id,
        gameState: {
            activePhase: typeof room.gameState.activePhase === "number"
                ? room.gameSettings.phaseOrder[room.gameState.activePhase] : room.gameState.activePhase,
            activePlayer,
            turnNumber: room.gameState.turnNumber,
            // Если расстановка продолжается, передаём её шаг, очередь, нерасставленных бандитов и места для выбора.
            setup: room.gameState.setup ? {
                stage: room.gameState.setup.stage,
                activePlayer: room.gameState.setup.activePlayer,
                playerIndex: room.gameState.setup.playerIndex,
                remainingBandits: room.gameState.setup.remainingBandits,
                targets: setupTargetsForRoom(room, room.gameState.setup.activePlayer)
            // Если этап расстановки уже завершён, в поле setup передаём null.
            } : null
        },
        activeTurn: publicActiveTurn(room.activeTurn),
        players: updatedPlayers.map(item => ({ id: item.id, name: item.name, color: item.color, generals: item.generals, boss: item.boss, balance: item.balance })),
        territory: { id: territory.id, owner: territory.owner, bandits: territory.bandits, activeBandits: territory.activeBandits }
    };
    // После старта обновляем также кошелёк того, кто получил первый ход.
    if (startingBalance) {
        try { await resetQuestDeck(room); }
        catch (error) { return sendError(playerID, error?.message || "Не удалось создать колоду квестов."); }
        // firstPlayerID — участник, который начнёт игру.
        const firstPlayerID = n(room.gameSettings.playingPlayerIDs[0]);
        room.questState.playerTurnSerials[String(firstPlayerID)] = 1;
    }
    // Дожидаемся успешного сохранения, прежде чем запускать обычные события начала игры.
    const saved = await persistAndBroadcast(room, playerID, false, setupDelta);
    if (!saved) return;
    // Готовая позиция может сразу выполнить условие задания. Всем экранам сообщаем первую фазу и деньги ходящего.
    if (startingBalance) {
        await sendStateQuestEvidence(room, "setup");
        await sendALL_roomUPD("nextPhase", {
            roomID: room.id,
            activePlayer: n(room.gameSettings.playingPlayerIDs[0]),
            activePhase: room.gameSettings.phaseOrder[0],
            policeLevel: room.gameState.policeLevel,
            balance: startingBalance,
            // При завершении шага передаём актуальные действия хода, оставляя пустыми списки тех изменений, которых здесь
            // нет.
            roomDelta: { gameState: { changes: {}, unset: [] }, players: [], territories: [], activeTurn: publicActiveTurn(room.activeTurn) }
        });
    }
    // Фигура принята, устройство может ждать следующего выбора.
    return true;
}
