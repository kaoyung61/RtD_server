// Рабочие копии данных на сервере. Map хранит пары ключ и значение, например номер комнаты и её состояние. При
// перезапуске данные загружаются из базы.
// serverMemory.js

// import {players, rooms, maps, playerSockets, socketPlayers} from "./serverMemory.js";
// import {readMemoryValue, updateMemoryValue} from "./serverMemory.js";

// Сервер помнит, какая команда сейчас меняет комнату, даже если внутри неё приходится ждать ответ базы.
import { AsyncLocalStorage } from "node:async_hooks";
import { attackerDamage } from "./gameLogic/battleEngine.js";
// Постоянное хранилище нужно при загрузке партии и для сохранения изменений вне текущего хода.
import { writeDatabaseObject, writeDatabaseValue, readDatabaseTable } from "./serverDatabase.js";
// Единая цель по славе нужна для старых комнат без этой настройки.
import { DEFAULT_GLORY_TO_WIN } from "./gameLogic/gameConstants.js";
import { syncPrisonSlots } from "./gameLogic/serverPrisonSlots.js";

// По игроку находим канал для личного ответа, а по каналу определяем автора действия.
export const playerSockets = new Map(); // playerId -> socket
// socketPlayers — номера вошедших игроков по их соединениям.
export const socketPlayers = new Map(); // socket -> playerId

// Профиль игрока, меняющееся положение партии и постоянная схема карты хранятся отдельно. Их связывают
// номера.
export const playersDB = new Map();
export const roomsDB = new Map();
export const mapsDB = new Map();
// Battles stay in memory while players respond to their battle prompts.
// Бой принадлежит конкретной комнате. Другие комнаты в это время могут разыгрывать собственные бои.
export const activeBattles = new Map(); // roomID -> battle
// У каждой комнаты своя очередь изменений. Контекст позволяет одной операции вызывать другую без ожидания
// самой себя.
const roomStateLockQueues = new Map();
// roomStateLockContext — список занятых комнат для цепочки вложенных вызовов.
const roomStateLockContext = new AsyncLocalStorage();

// Перед изменением комнаты ждёт предыдущую операцию с этой же комнатой. Возвращает результат переданного
// действия и освобождает очередь даже при ошибке. Игра в разных комнатах может идти одновременно. В одной
// комнате второе действие ждёт, пока закончится первое.
export async function withRoomStateLock(roomID, action) {
    // Ключ очереди — номер комнаты. Строка «5» и число 5 должны вести в одну очередь.
    const key = Number(roomID);
    // Смотрим, какими комнатами уже занимается эта команда. Повторный захват своей очереди привёл бы к вечному
    // ожиданию.
    const heldLocks = roomStateLockContext.getStore();
    // Вложенный вызов уже владеет этой комнатой. Выполняем действие сразу, иначе пришлось бы ждать самих себя.
    if (heldLocks?.has(key)) return action();
    // previous завершится, когда освободится очередь. Для первого действия ждать нечего.
    const previous = roomStateLockQueues.get(key) ?? Promise.resolve();
    // В release сохраним функцию, которая после окончания работы пропустит следующую операцию.
    let release;
    // При создании Promise сразу запоминаем функцию завершения в release. Пока её не вызовут, current будет ждать.
    const current = new Promise(resolve => { release = resolve; });
    // Когда предыдущая работа закончится, внутренняя функция вернёт current. Так следующее действие дождётся и нас.
    const chain = previous.then(() => current);
    // Ставим это ожидание в конец очереди именно нашей комнаты.
    roomStateLockQueues.set(key, chain);
    // Ждём своей очереди, прежде чем менять данные.
    await previous;
    // Во вложенном вызове сохраняем прежние занятые комнаты и добавляем нынешнюю. Параллельные команды не должны
    // получить эти права.
    try {
        // nestedLocks — комнаты, занятые с учётом нового действия.
        const nestedLocks = new Set(heldLocks ?? []);
        nestedLocks.add(key);
        // Вызываем действие с учётом уже занятых комнат и возвращаем его результат после завершения.
        return await roomStateLockContext.run(nestedLocks, action);
    }
    // Даже если обработка завершится ошибкой, следующая команда должна дождаться своей очереди и продолжить.
    finally {
        // Разрешаем продолжить следующему участнику очереди даже после ошибки.
        release();
        // Удаляем очередь только если после нас ещё никто не встал в неё.
        if (roomStateLockQueues.get(key) === chain) roomStateLockQueues.delete(key);
    }
}

// Перед отправкой боя клиенту оставляет текущий раунд и итоговые потери. Возвращает краткую запись или null,
// если боя нет.
export function publicBattleState(battle) {
    // Если в комнате нет боя, клиент сможет закрыть старое окно.
    if (!battle) return null;
    // Берём только те сведения, по которым экран восстановит участников, очередность бросков и доступные решения.
    const { id, roomID, attackerID, defenderID, fromTerrID, toTerrID, status, winner, isDoubleAttack,
        nextAttackerRollerID, attacker, defender,
        policeDefender, defenderCanRetreat, retreatOptions, retreatingSide, pendingBossRetreat, gloryAwards, glorySharePending,
        pendingRetreatRequest, pendingBackshot, backshotResult,
        rollReadyPlayers, rounds } = battle;
    // При подготовке сводки проходит все раунды и возвращает общие и личные потери указанной стороны.
    const summarizeLosses = side => {
        // До первого попадания потери равны нулю. Для союзников дополнительно считаем урон каждой группе.
        const summary = { bandits: 0, generals: 0, boss: false, byPlayer: [] };
        const byPlayer = new Map();
        // В каждом раунде учитываем потери именно той стороны, для которой готовим сводку.
        for (const round of rounds ?? []) {
            const losses = side === "attacker" ? round.attackerLosses : round.defenderLosses;
            // Бандитов и генералов складываем по раундам. Для босса достаточно знать, был ли он ранен хотя бы однажды.
            summary.bandits += Number(losses?.bandits) || 0;
            summary.generals += losses?.generals?.length || 0;
            summary.boss ||= Boolean(losses?.boss);
            // В общем отряде потери относятся к разным игрокам. Собираем их по личным номерам, даже если бросали по
            // очереди.
            for (const loss of losses?.byPlayer ?? []) {
                const playerID = Number(loss.playerID);
                const playerLoss = byPlayer.get(playerID) ?? { playerID, bandits: 0, generals: 0, boss: false };
                // Учитываем потери этого союзника сверх уже записанных в прошлых раундах.
                playerLoss.bandits += Number(loss.bandits) || 0;
                playerLoss.generals += loss.generals?.length || 0;
                playerLoss.boss ||= Boolean(loss.boss);
                byPlayer.set(playerID, playerLoss);
            }
        }
        // Перед отправкой превращаем таблицу по номерам в список, который сохранится в сообщении JSON.
        summary.byPlayer = [...byPlayer.values()];
        return summary;
    };
    // Обеим сторонам показываем общие потери за бой, даже когда на экране только последний бросок.
    const totalLosses = {
        attacker: summarizeLosses("attacker"),
        defender: summarizeLosses("defender")
    };
    // Для анимации достаточно последнего раунда. До первого броска его ещё нет.
    const sourceRound = rounds?.[rounds.length - 1] ?? null;
    // В currentRound передаём только нужную для показа часть последнего раунда. Исходные копии армий остаются на
    // сервере.
    const currentRound = sourceRound ? {
        // Кубики, потери и имя бросавшего должны относиться к одному и тому же раунду.
        roundNumber: sourceRound.roundNumber,
        attackerRolls: sourceRound.attackerRolls,
        defenderRolls: sourceRound.defenderRolls,
        attackerLosses: sourceRound.attackerLosses,
        attackerRollerID: sourceRound.attackerRollerID,
        defenderLosses: sourceRound.defenderLosses
    // Если не было ни одного раунда, в текущем раунде будет null.
    } : null;
    // Вместе с итогами передаём открытые вопросы и готовность. После переподключения игрок увидит, от кого ждут
    // решения.
    return {
        id, roomID, attackerID, defenderID, fromTerrID, toTerrID, status, winner, isDoubleAttack,
        nextAttackerRollerID, attacker, defender,
        policeDefender, defenderCanRetreat, retreatOptions, retreatingSide, pendingBossRetreat, gloryAwards, glorySharePending,
        pendingRetreatRequest, pendingBackshot, backshotResult, totalLosses,
        damageByAttacker: isDoubleAttack ? attackerDamage(battle) : undefined,
        rollReadyPlayers: rollReadyPlayers ?? [],
        currentRound
    };
}

// До приёма соединений загружает игроков, комнаты и карты, дополняет старые записи и восстанавливает бои. При
// сбое загрузки прерывает запуск. После завершения не передаёт вызывающему коду отдельного результата.
export async function loadServerMemory() {
    // Для восстановления партии нужны все три набора данных. Без карты нельзя проверить путь, без игроков
    // определить владельцев.
    const dbPlayers = await readDatabaseTable("players");
    // dbRooms — строки, полученные из базы при запуске.
    const dbRooms = await readDatabaseTable("rooms");
    // dbMaps — строки, полученные из базы при запуске.
    const dbMaps = await readDatabaseTable("maps");

    // Прерываем загрузку, если хотя бы одна таблица недоступна. Сбой чтения не должен выглядеть как пустая игра.
    if (!Array.isArray(dbPlayers) || !Array.isArray(dbRooms) || !Array.isArray(dbMaps)) {
        throw new Error("Could not load required players, rooms, and maps data from Supabase.");
    }

    // Загружаем игроков по номерам, чтобы при входе находить нужную запись без обращения к базе.
    for (const player of dbPlayers) playersDB.set(player.id, player);
    for (const room of dbRooms) {
        // The quest deck is dealt after the opening placement. A previous game's required
        // NOT NULL database value must not be reused while a new game's setup is in progress.
        // В незаконченной расстановке старые карты квестов не действуют. Новую колоду раздадут после размещения фигур.
        if (room.gameState?.activePhase === "setup") room.questState = null;
        // Отмечаем комнаты, где при загрузке пришлось дополнить или исправить старые правила.
        roomsDB.set(room.id, room);
        let roomWasUpdated = false;
        room.gameSettings ??= {};
        // Убираем устаревшую настройку поражения от полиции перед применением нынешних правил.
        if (Object.hasOwn(room.gameSettings, "policeDefeatMultiplier")) {
            delete room.gameSettings.policeDefeatMultiplier;
            roomWasUpdated = true;
        }
        // Уже заданные числовые правила комнаты оставляем в силе. Значения по умолчанию нужны лишь там, где
        // подходящего числа нет.
        for (const [setting, value] of Object.entries({ initialBandits: 20, startingMoney: 1000, policeDepartments: 3, policeBandits: 15,
            policeRaid: 4, policeDefeatLimit: 8, questHandSize: 3 })) {
            if (!Number.isFinite(Number(room.gameSettings[setting]))) {
                room.gameSettings[setting] = value;
                roomWasUpdated = true;
            }
        }
        // Для старых комнат восстанавливаем способ выбора очереди, стартовой земли и полицейских правил.
        room.gameSettings.playerOrderMode ??= "manual";
        room.gameSettings.startingTerritoryMode ??= "random";
        room.gameSettings.policeDepartmentsMode ??= "auto";
        room.gameSettings.policeRaidMode ??= "auto";
        room.gameSettings.policeDefeatLimitMode ??= "auto";
        // Семь здесь считается старым порогом. Заменяем его и непригодные значения текущим стандартом.
        if (!(Number(room.gameSettings.gloryToWin) > 0) || Number(room.gameSettings.gloryToWin) === 7) {
            // Без корректной цели нельзя проверить победу по славе. Берём общий порог игры.
            room.gameSettings.gloryToWin = DEFAULT_GLORY_TO_WIN;
            roomWasUpdated = true;
        }
        // Игрок без прежней записи очков начинает с нуля. Это позволяет сравнивать его результат с остальными.
        for (const player of room.playersState ?? []) {
            if (!Number.isFinite(Number(player.gloryPoints))) {
                player.gloryPoints = 0;
                roomWasUpdated = true;
            }
        }
        // Исправленные при загрузке данные сохраняем, чтобы следующий запуск не потребовал той же обработки.
        if (syncPrisonSlots(room.playersState ?? []).length) roomWasUpdated = true;
        if (roomWasUpdated) {
            const { gameSettings, playersState } = room;
            const persisted = await writeDatabaseObject("rooms", "id", room.id, { gameSettings, playersState });
            if (!persisted) console.error(`[GLORY] Failed to initialize room ${room.id} glory fields.`);
        }
        // Если игра прервалась на сражении, оно должно снова появиться у участников.
        const battle = room.activeTurn?.activeBattle;
        if (battle) {
            // Старые обозначения стадий приводим к состоянию, в котором нынешний экран может запросить бросок.
            if (battle.status === "await_defender") battle.status = "await_rolls";
            if (battle.status === "fighting") {
                // Older servers stored every round before showing the battle.
                // No territory changes were committed yet, so resume from the initial armies.
                // У незавершённого старого боя убираем преждевременный результат, чтобы стороны могли бросить заново.
                battle.status = "await_rolls";
                battle.rounds = [];
                // До сохранения итогов боя берём независимую копию первоначального отряда нападения.
                battle.attacker = structuredClone(battle.initialAttacker);
                // Так же восстанавливаем защиту до первого броска.
                battle.defender = structuredClone(battle.initialDefender);
                delete battle.winner;
            }
            // Прерванный расчёт нельзя продолжить с середины. Просим игроков заново подтвердить готовность.
            if (battle.status === "rolling" || battle.status === "resolving_retreat") {
                battle.status = "await_rolls";
                battle.rollReadyPlayers = [];
            }
            // Даже бой без единого броска должен быть доступен по номеру комнаты.
            battle.rounds ??= [];
            battle.rollReadyPlayers ??= [];
            // Старый сервер мог оставить союзника ждать подтверждения от полиции.
            if (battle.isDoubleAttack && battle.policeDefender && battle.status === "await_rolls") {
                battle.rollReadyPlayers = [];
            }
            activeBattles.set(Number(room.id), battle);
        }
    }
    // Карты загружаются один раз и могут использоваться в разных партиях.
    for (const map of dbMaps) mapsDB.set(map.id, map);
}

// При поиске в памяти возвращает поле первой подходящей записи, всю запись для «*» или null.
export function readMemoryValue(memoryMap, searchColumn, searchValue, returnColumn) {
    // Сравниваем по выбранному свойству, например имени. При совпадении можно запросить одно поле или всю запись.
    for (const object of memoryMap.values()) {
        if (object[searchColumn] === searchValue) {
            if (returnColumn === "*") return object;
            return object[returnColumn] ?? null;
        }
    }
    // Отсутствие записи позволяет вызывающей функции сообщить, что игрок или комната не найдены.
    return null;
}

// При изменении поля комнаты обновляет память и возвращает признак успеха. Для игрока или карты возвращает
// обещание результата записи в базу.
export function updateMemoryValue(memoryMap, id, column, value) {
    // Номера после чтения из разных источников бывают строками и числами. Проверяем оба варианта до отказа.
    const object = memoryMap.get(Number(id)) ?? memoryMap.get(id);
    if (!object) { console.log(`Memory object '${id}' not found`); return false; }

    // Вид записи определяет, куда и когда попадёт правка.
    const tableName = memoryMap === roomsDB ? "rooms" : memoryMap === playersDB ? "players" : "maps";

    // Состояние комнаты меняется в памяти сразу. Запись партии в базу происходит отдельно.
    if (memoryMap === roomsDB) {
        // У комнаты меняем только значение в оперативной памяти. Запись партии в базу выполняется в других местах.
        object[column] = value;
        return true;
    }
    // Для других записей сначала ждём результата постоянного сохранения.
    return persistNonRoomMemoryValue(memoryMap, tableName, id, column, value);
}

// Для игрока или карты сначала пытается записать поле в базу, затем обновляет память. Возвращает признак
// успеха.
async function persistNonRoomMemoryValue(memoryMap, tableName, id, column, value) {
    // Пока база не ответит, нельзя выдавать новое значение за подтверждённое.
    let success;
    try { success = await writeDatabaseValue(tableName, "id", id, column, value); }
    // При обрыве связи сохраняем в памяти прежнее значение и сообщаем о сбое.
    catch (error) {
        console.error(`[DB] Update threw for ${tableName}.${column}, ID '${id}':`, error?.message ?? error);
        return false;
    }
    // Проверяем ответ перед изменением копии, которой пользуются текущие подключения.
    if (!success) { console.log(`Database update failed: ${tableName}.${column}, ID '${id}'`); return false; }
    // Теперь обновлённое значение доступно и следующим запросам к памяти сервера.
    const object = memoryMap.get(Number(id)) ?? memoryMap.get(id);
    if (object) object[column] = value;
    return true;
}
