// Смена фаз и повседневные действия. Для разбора хода начните с client_requestNextPhase, для расчёта денег с
// calculatePlayerBalance.
// Подключаем обмен сообщениями с игроками из ./serverNetwork.js.
import { sendToPlayer } from "../serverNetwork.js";
// В комнате хранится общая позиция. По соединению узнаём, кто вправе её изменить, и рассылаем принятые
// изменения всем участникам.
import { sendALL_roomUPD, publicActiveTurn } from "./serverLoginRequest.js";
import { getPlayerId} from "../serverNetwork.js";
import {playersDB, roomsDB, mapsDB, playerSockets, socketPlayers, activeBattles, withRoomStateLock} from "../serverMemory.js";
import {readMemoryValue, updateMemoryValue} from "../serverMemory.js";
// Для проверки пути нужна схема карты, а для восстановления игры после перезапуска нужна запись состояния в
// базе.
import {writeDatabaseObject} from "../serverDatabase.js";
import {mapForRoom} from "./serverGameSetupUtils.js";
// При смене фаз проверяем заключённых, действия полиции и выполнение заданий. По журналу потом можно
// восстановить ход партии.
import { resolvePolicePhase, releaseDuePrisoners } from "./serverPolice.js";
import { syncPrisonSlots } from "./serverPrisonSlots.js";
import { sendQuestEvidence, sendStateQuestEvidence, expireRecaptureWindows } from "./serverQuests.js";
import { logRoom, roomActorName } from "../roomLogger.js";

// За время ожидания записи в базу может прийти ещё одно нажатие «Далее». Запоминаем комнаты, в которых уже
// начался переход.
const phaseAdvancesInProgress = new Set();

// В начале фазы возвращает копию данных, по которой можно отменить действия этой фазы.
export function makePhaseSnapshot(roomInfo, phase, playerID) {
    // Из копии хода убираем старые снимки. Иначе при каждой новой отмене в памяти росла бы цепочка вложенных
    // копий.
    const activeTurn = structuredClone(roomInfo.activeTurn ?? {});
    delete activeTurn.phaseUndoSnapshot;
    delete activeTurn.phaseStartSnapshot;
    // Привязываем снимок к игроку и фазе. При отмене деньги, фигуры и владения должны вернуться к одному моменту.
    const snapshot = {
        phase,
        playerID: Number(playerID),
        gameState: structuredClone(roomInfo.gameState),
        activeTurn,
        playersState: structuredClone(roomInfo.playersState),
        territoriesState: structuredClone(roomInfo.territoriesState)
    };
    // При включённых заданиях откатываем и их состояние, чтобы отменённое действие не осталось засчитанным.
    if (roomInfo.questState != null) snapshot.questState = structuredClone(roomInfo.questState);
    return snapshot;
}

// Перед рассылкой сравнивает записи по номеру и возвращает только изменения и список удалённых полей.
function changedRecords(before = [], after = [], skip = new Set()) {
    // Сравниваем записи по номеру. Перестановка игроков в списке сама по себе не меняет ни их денег, ни фигур.
    const beforeByID = new Map(before.map(item => [Number(item.id), item]));
    return after.flatMap(item => {
        // Когда записи на клиенте ещё нет, он сможет создать её только из полного набора полей.
        const old = beforeByID.get(Number(item.id));
        if (!old) return [{ id: item.id, changes: { ...item } }];
        // Для существующей записи различаем замену и удаление. Если просто пропустить исчезнувшее поле, на экране
        // останется старое значение.
        const changes = {};
        // unset — имена полей, которые нужно удалить.
        const unset = [];
        // Смотрим ключи обеих версий, иначе пропустим удалённые поля. Номер уже известен получателю, а часть сведений
        // отправляется отдельно.
        for (const key of new Set([...Object.keys(old), ...Object.keys(item)])) {
            if (key === "id" || skip.has(key)) continue;
            // Удаления перечисляем явно. Вложенные данные, например списки генералов, сравниваем по содержимому.
            if (!Object.hasOwn(item, key)) unset.push(key);
            else if (JSON.stringify(old[key]) !== JSON.stringify(item[key])) changes[key] = item[key];
        }
        // Запись без изменений не занимает места в сообщении комнате.
        return Object.keys(changes).length || unset.length ? [{ id: item.id, changes, unset }] : [];
    });
}

// При смене фазы сравнивает два состояния партии и возвращает изменённые и удалённые поля.
function changedGameState(before = {}, after = {}) {
    // У клиента должны исчезнуть и завершённые вопросы, например выбор потерь за долги. Для этого передаём
    // отдельный список исчезнувших полей.
    const changes = {};
    const unset = [];
    // Игрок и фаза передаются отдельно в понятном клиенту виде. Повторять здесь их служебные номера нельзя.
    const skip = new Set(["activePhase", "activePlayer", "policeLevel", "pendingWageLoss"]);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (skip.has(key)) continue;
        // Отмечаем, что нужно стереть, а для остальных полей отправляем только новые значения.
        if (!Object.hasOwn(after, key)) unset.push(key);
        else if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changes[key] = after[key];
    }
    return { changes, unset };
}




// По команде перемещения проверяет ход и отряд, переносит фигуры и сообщает результат комнате. При отказе
// может вернуть признак отправки сообщения, при обычном завершении отдельного значения нет.
export async function client_requestMove(socket, requestData){
    // Право двигать фигуры определяем по подключению. Пока идёт бой, его участники должны оставаться на своих
    // местах.
    let playerID = getPlayerId(socket);
    if (activeBattles.has(Number(requestData.roomID))) { return sendToPlayer(playerID, { command: "battleError", code: "battleAlreadyActive", text: "Дождитесь завершения боя." }); }
    // Комната задаёт карту и правила. После её закрытия старый щелчок по карте уже не имеет силы.
    let roomInfo = await readMemoryValue(roomsDB, "id", Number(requestData.roomID), "*");
    if (!roomInfo) return sendToPlayer(playerID, { command: "battleError", text: "Комната не найдена." });
    // Наблюдатели видят карту наравне с игроками, но не могут отдавать приказы отрядам.
    const gameSettings = roomInfo.gameSettings;
    if (!(gameSettings.playingPlayerIDs ?? gameSettings.playerOrder).map(Number).includes(Number(playerID))) {
        return sendToPlayer(playerID, { command: "battleError", text: "Вы отключены от игры администратором." });
    }
    // Если сервер хранит место в очереди, узнаём по нему личный номер ходящего. Первая позиция имеет номер 1.
    const activePlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    // Номер фазы зависит от порядка в этой комнате. Сравниваем название, чтобы команда движения не сработала в
    // чужой ход или другую фазу.
    const activePhase = typeof roomInfo.gameState.activePhase === "number"
        ? gameSettings.phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase;
    if (Number(playerID) !== Number(activePlayerID) || activePhase !== "move") {
        return sendToPlayer(playerID, { command: "errMove_Wrong_activePlayer", text: "Сейчас нельзя передвигать фигуры." });
    }

    // Разделяем пункт отправления, пункт назначения и число бандитов. Командиры учитываются отдельно.
    const fromID = Number(requestData.fromTerrID), toID = Number(requestData.toTerrID);
    const bandits = Number(requestData.bandits);
    // Сначала вносим изменения в копии. Если проверка не пройдёт, игрок не потеряет часть отряда.
    const territories = structuredClone(roomInfo.territoriesState ?? []);
    const players = structuredClone(roomInfo.playersState ?? []);
    // Ищем оба гарнизона и владельца командиров на текущей карте партии.
    const source = territories.find(t => Number(t.id) === fromID);
    const destination = territories.find(t => Number(t.id) === toID);
    const player = players.find(p => Number(p.id) === Number(playerID));
    // Соседство определяет схема карты. Если один из участков исчез, установить допустимый путь нельзя.
    const map = mapForRoom(roomInfo);
    const mapSource = map?.territories?.find(t => Number(t.id) === fromID);
    if (!source || !destination || !player || !mapSource) return sendToPlayer(playerID, { command: "battleError", text: "Территория не найдена." });
    // Движение возможно за один переход между своими участками. На чужую землю игрок попадает через атаку.
    if (Number(source.owner) !== Number(playerID) || Number(destination.owner) !== Number(playerID)
        || !(mapSource.neighbors ?? mapSource.near ?? []).some(id => Number(id) === toID)) {
        return sendToPlayer(playerID, { command: "battleError", text: "Перемещаться можно только на свою соседнюю территорию." });
    }
    // Все бандиты защищают землю, но двигаться в этой фазе могут только те, кто ещё не ходил.
    const currentBandits = Number(source.bandits) || 0;
    const activeBandits = Number(source.activeBandits) || 0;
    // Для ухода с последним бандитом нужно проверить, удастся ли забрать и всех стоящих здесь командиров.
    const abandonTerritory = requestData.abandonTerritory === true;
    const sourceBoss = player.boss && Number(player.boss.pos) === fromID;
    const sourceGenerals = (player.generals ?? []).filter(g => Number(g.pos) === fromID);
    // В запросе игрок выбирает босса и генерала отдельно. Сверяем выбор с реальными фигурами на исходном участке.
    const movesBoss = Boolean(requestData.boss);
    const movesGeneral = Boolean(requestData.general);
    // Если босс уже ходил или не выбран, он останется на месте и помешает освободить землю.
    const bossCannotMove = sourceBoss && (!movesBoss || player.boss.active !== true);
    // За один приказ можно переместить одного доступного генерала. Оставить второго на освобождаемой земле
    // нельзя.
    const generalsCannotMove = sourceGenerals.length > 1
        || sourceGenerals.some(g => g.active !== true) || (sourceGenerals.length === 1 && !movesGeneral);
    // Полностью уйти можно только с последним подвижным бандитом и всеми местными командирами.
    if (abandonTerritory && (currentBandits !== 1 || bandits !== 1 || activeBandits < 1 || bossCannotMove || generalsCannotMove)) {
        return sendToPlayer(playerID, { command: "battleError", code: "moveCannotAbandonTerritory", text: "Для освобождения территории нужно вывести с неё все доступные фигуры, оставив одного бандита." });
    }
    // При обычном движении оставляем минимум одного охранника. Прибывшие ранее в эту фазу бандиты второй раз не
    // ходят.
    if (!abandonTerritory && (!Number.isInteger(bandits) || bandits < 0 || currentBandits < 1 || bandits > currentBandits - 1 || bandits > activeBandits)) {
        return sendToPlayer(playerID, { command: "battleError", code: "moveMustLeaveBandit", text: "На исходной территории должен остаться хотя бы один бандит." });
    }
    // В selected считаем бандитов, босса и генерала, выбранных для перемещения. Каждый выбранный командир добавляет
    // к числу бандитов единицу.
    const selected = bandits + Number(movesBoss) + Number(movesGeneral);
    // Не разрешаем пустой приказ или перенос отсутствующей фигуры.
    const general = (player.generals ?? []).find(g => Number(g.pos) === fromID);
    if (selected < 1 || (movesBoss && !sourceBoss) || (movesGeneral && !general)) {
        return sendToPlayer(playerID, { command: "battleError", text: "Выбранный отряд больше не находится на исходной территории." });
    }
    // Второй генерал на одном участке недопустим даже при движении между своими владениями.
    if (movesGeneral && (player.generals ?? []).some(g => Number(g.pos) === toID)) {
        return sendToPlayer(playerID, { command: "battleError", text: "На территории уже находится генерал." });
    }
    // Переносим командиров и сразу отмечаем, что их право движения в этой фазе израсходовано.
    if (movesBoss) { player.boss.pos = toID; player.boss.active = false; }
    if (movesGeneral) { general.pos = toID; general.active = false; }
    // Убывшие уменьшают и гарнизон, и запас доступных для движения бандитов.
    source.bandits = currentBandits - bandits;
    source.activeBandits = Math.max(0, (Number(source.activeBandits) || 0) - bandits);
    // При полном уходе земля становится ничьей. На новом месте отряд усиливает защиту, но не получает повторный
    // ход.
    if (abandonTerritory) source.owner = 0;
    destination.bandits = (Number(destination.bandits) || 0) + bandits;
    // Отметка о движении относится ко всему ходу. Остальную его историю сохраняем для дальнейших проверок.
    const activeTurn = structuredClone(roomInfo.activeTurn ?? {});
    activeTurn.moveOccurred = true;
    // До уведомления игроков соединяем новые позиции командиров, гарнизоны и историю движения в комнате.
    roomInfo.playersState = players;
    roomInfo.territoriesState = territories;
    roomInfo.activeTurn = activeTurn;
    // По записи в журнале можно восстановить путь, состав отряда и причину освобождения земли.
    logRoom(roomInfo.id, "MOVE", {
        playerID: Number(playerID), player: roomActorName(roomInfo, playerID),
        fromTerritory: fromID, toTerritory: toID, bandits,
        general: movesGeneral, boss: movesBoss, abandonedTerritory: abandonTerritory
    });
    // Всем экранам передаём одни и те же конечные точки и состав. Они нужны для анимации и обновления двух
    // гарнизонов.
    sendALL_roomUPD("move", {
        roomID: roomInfo.id,
        playerID,
        fromTerrID: fromID,
        toTerrID: toID,
        bandits,
        // Номер оставленной территории передаём лишь при полном уходе отряда.
        ...(abandonTerritory ? { abandonedTerrID: fromID } : {}),
        general: movesGeneral,
        boss: movesBoss,
        // Администратору нужно знать, доступна ли отмена после этого приказа.
        phaseUndo: publicActiveTurn(activeTurn).phaseUndo ?? null
    });
}



// По нажатию «Далее» проверяет игрока и незаконченные действия. При успехе передаёт ход функции смены фазы.
// При отказе может вернуть признак отправки сообщения, при обычном завершении отдельного значения нет.
export async function client_requestNextPhase(socket, requestData){
    /*
    sendtoServer("requestNextPhase", {roomID: activeGameState.roomID, playerID: myPlayerInfo.id});
    */
    //console.log(roomsDB)

    // Смена фазы во время боя могла бы передать ход до применения потерь.
    let playerID = getPlayerId(socket);
    if (activeBattles.has(Number(requestData.roomID))) { return sendToPlayer(playerID, { command: "battleError", code: "battleAlreadyActive", text: "Дождитесь завершения боя." }); }
    // Пока есть незакрытое предложение союзнику, фазу атаки завершать нельзя.
    let roomInfo = readMemoryValue(roomsDB, "id", Number(requestData.roomID), "*");

    //console.log(roomInfo)

    if (!roomInfo) return sendToPlayer(playerID, { command: "battleError", text: "Комната не найдена." });
    if (roomInfo.activeTurn?.pendingDoubleAttack) return sendToPlayer(playerID, { command: "battleError", code: "doubleAttackPending", text: "Сначала завершите переговоры о двойной атаке." });
    // Перевести игру на следующий шаг может только участник текущей партии.
    const gameSettings = roomInfo.gameSettings;
    if (!(gameSettings.playingPlayerIDs ?? gameSettings.playerOrder).map(Number).includes(Number(playerID))) {
        return sendToPlayer(playerID, { command: "battleError", text: "Вы отключены от игры администратором." });
    }
    // Сравниваем отправителя с владельцем хода, учитывая способ записи очереди в комнате.
    const activePlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    if (Number(playerID) !== Number(activePlayerID)){ return sendToPlayer(playerID, { command: "errNextPhase_Wrong_activePlayer", text: "Its not your turn!" });}
    // Если игрок дважды нажал «Далее», второе сообщение относится к прошлой фазе и не должно пропустить
    // следующую.
    const currentPhase = typeof roomInfo.gameState.activePhase === "string"
        ? roomInfo.gameState.activePhase : gameSettings.phaseOrder[roomInfo.gameState.activePhase];
    if (requestData.expectedPhase && requestData.expectedPhase !== currentPhase) return;
    // Сначала игрок выбирает место возвращения освобождённых. От состава гарнизонов зависит расчёт зарплат.
    if (roomInfo.gameState.pendingPrisonRelease?.length) {
        return sendToPlayer(playerID, { command: "battleError", text: "Сначала выберите территорию для освобождённых из тюрьмы." });
    }
    // Пока игрок не снял всех неоплаченных бандитов, ещё неизвестно, сколько сил у него останется.
    if (roomInfo.gameState.pendingWageLoss?.playerID) {
        return sendToPlayer(playerID, { command: "battleError", text: "Сначала выберите территории, с которых уйдут бандиты из-за нехватки на зарплаты." });
    }
    // После всех проверок начинаем переход из фазы, которую действительно видел игрок.
    return advanceRoomPhase(roomInfo, currentPhase);
}

// При переходе к следующей фазе ставит изменения комнаты в очередь. Возвращает false при повторном переходе
// или результат самой смены.
export async function advanceRoomPhase(roomInfo, expectedCurrentPhase = null) {
    // У каждой комнаты своя отметка о переходе. Один и тот же ход нельзя завершить одновременно двумя командами.
    const roomID = Number(roomInfo.id);
    // Дождавшись своей очереди, проверяем повторный запрос. Возвращаем false при повторе или результат перехода к
    // следующей фазе.
    return withRoomStateLock(roomID, async () => {
        if (phaseAdvancesInProgress.has(roomID)) return false;
        phaseAdvancesInProgress.add(roomID);
        // Снимаем отметку и при ошибке, чтобы комната не зависла на одной фазе.
        try { return await advanceRoomPhaseInternal(roomInfo, expectedCurrentPhase); }
        finally { phaseAdvancesInProgress.delete(roomID); }
    });
}

// После получения очереди завершает старую фазу, выбирает следующую и рассылает изменения. При невозможном
// переходе возвращает false.
async function advanceRoomPhaseInternal(roomInfo, expectedCurrentPhase = null) {
    // После объявления победителя нельзя запускать новый расчёт дохода или действия полиции.
    if (roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return false;
    // Сохраняем положение до перехода, чтобы позже вычислить изменения карты, игроков и заданий за этот шаг.
    const phaseRollback = {
        gameState: structuredClone(roomInfo.gameState),
        activeTurn: structuredClone(roomInfo.activeTurn),
        playersState: structuredClone(roomInfo.playersState),
        territoriesState: structuredClone(roomInfo.territoriesState),
        questState: roomInfo.questState == null ? roomInfo.questState : structuredClone(roomInfo.questState)
    };
    // Для старых записей без этих полей начинаем с нулевого напряжения и первого круга.
    roomInfo.gameState.policeLevel ??= 0;
    roomInfo.gameState.turnNumber ??= 1;
    // Удаляем следы старого расчёта полиции, чтобы они не попали в состояние новой фазы.
    delete roomInfo.gameState.policeCycle;
    delete roomInfo.gameState.pendingPoliceRaids;
    delete roomInfo.gameState.policePhaseRound;
    
    // Фазы могут идти в разном порядке. Сначала выясняем название нынешней фазы по правилам данной комнаты.
    const gameSettings = roomInfo.gameSettings;
    const phaseOrder = gameSettings.phaseOrder;
    const phaseName = typeof roomInfo.gameState.activePhase === "string"
        ? roomInfo.gameState.activePhase : phaseOrder[Number(roomInfo.gameState.activePhase)];
    // Пока запрос ждал очереди, игра могла уже перейти дальше.
    if (expectedCurrentPhase && phaseName !== expectedCurrentPhase) return false;
    // Находим две независимые позиции в списках. Фазы считаются с нуля, а очередь игроков хранится с единицы.
    const currentIndex = phaseOrder.indexOf(phaseName);
    // playerIndex — индекс игрока в списке, начиная с нуля.
    const playerIndex = typeof roomInfo.gameState.activePlayer === "number"
        ? roomInfo.gameState.activePlayer - 1
        : gameSettings.playerOrder.findIndex(id => Number(id) === Number(roomInfo.gameState.activePlayer));
    // Если порядок фаз не определён, останавливаемся до начислений. Иначе можно было бы выдать доход повторно.
    if (currentIndex < 0 || !phaseOrder.length) {
        console.error("Cannot advance room with unknown phase", roomInfo.id, phaseName, phaseOrder);
        return false;
    }
    // Для итогов заданий важен тот, кто заканчивает ход. Следующим может стать уже другой игрок.
    const completedPlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? Number(gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1]) : Number(roomInfo.gameState.activePlayer);
    const completedPlayer = roomInfo.playersState.find(player => Number(player.id) === completedPlayerID);
    // Выбывших и наблюдателей нужно пропускать, даже если их номера остались в старой очереди.
    const playingPlayerIDs = new Set((gameSettings.playingPlayerIDs ?? gameSettings.playerOrder).map(Number));
    const completedPlayerEliminated = Boolean(completedPlayer?.eliminated) || !playingPlayerIDs.has(completedPlayerID);
    if (roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return false;
    // По окончании атаки закрываем истёкшие возможности засчитать возврат утраченной земли.
    if (phaseName === "attack" && roomInfo.questState) {
        await expireRecaptureWindows(roomInfo, completedPlayerID);
    }
    // Суммируем покупки за фазу. Несколько отдельных наймов бандитов считаются вместе, для генерала важен сам
    // факт найма.
    if (phaseName === "hire" && roomInfo.questState) {
        // hires — уже сделанные покупки этого хода для проверки лимитов.
        const hires = (roomInfo.activeTurn?.hire ?? []).filter(item => Number(item.playerID) === completedPlayerID);
        await sendQuestEvidence(roomInfo, { phase: "hire", playerID: completedPlayerID,
            bandits: hires.reduce((sum, item) => sum + (Number(item.bandits) || 0), 0),
            general: hires.some(item => item.general === true) });
    }
    // Проверяем задания по итоговой карте до того, как сменится действующий игрок.
    if (roomInfo.questState) await sendStateQuestEvidence(roomInfo, phaseName);
    // Следующая фаза на один шаг дальше. Остаток от деления на число фаз возвращает нас к первой после последней.
    let nextPhase = phaseOrder[(currentIndex + 1) % phaseOrder.length];
    // Обычно продолжаем ход того же игрока. Новый круг начинается лишь после перехода через конец очереди.
    let nextPlayerIndex = Math.max(0, playerIndex);
    let roundEnded = false;
    // После полицейской фазы выбывший игрок отдаёт ход, даже если в расписании для него есть ещё шаги.
    const skipEliminatedTurn = completedPlayerEliminated && phaseName === "police";
    const turnEnded = phaseName === phaseOrder[phaseOrder.length - 1];
    const playerTurnEnded = turnEnded || skipEliminatedTurn;
    // Счётчик завершённых ходов нужен для событий с отсрочкой. Смена одной фазы сама по себе его не увеличивает.
    if (playerTurnEnded) {
        roomInfo.gameState.completedPlayerTurns = Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0) + 1;
    }
    // Ищем следующего живого участника по кругу. Одного полного обхода достаточно, даже если выбыло несколько
    // игроков подряд.
    if (playerTurnEnded) {
        const orderLength = gameSettings.playerOrder.length;
        const nextAliveOffset = Array.from({ length: orderLength }, (_, offset) => offset + 1).find(offset => {
            const candidateID = Number(gameSettings.playerOrder[(Math.max(0, playerIndex) + offset) % orderLength]);
            const candidate = roomInfo.playersState.find(player => Number(player.id) === candidateID);
            return !candidate?.eliminated && playingPlayerIDs.has(candidateID);
        });
        // Если некому передать ход, не запускаем фазу за несуществующего игрока.
        if (nextAliveOffset === undefined) return false;
        // Прибавляем расстояние до следующего играющего. Остаток от деления на длину очереди позволяет перейти с конца
        // на начало.
        nextPlayerIndex = (Math.max(0, playerIndex) + nextAliveOffset) % orderLength;
        // Если при движении вперёд перешли за последнее место, закончился полный круг.
        roundEnded = Math.max(0, playerIndex) + nextAliveOffset >= orderLength;
        // После конца очереди начинается новый круг. Новый игрок стартует с первой фазы своих правил.
        if (roundEnded) roomInfo.gameState.turnNumber += 1;
        nextPhase = phaseOrder[0];
    }
    // Для заданий у каждого игрока своя нумерация ходов. По ней отличаем новое право предъявить карту от
    // повторной заявки за прежний ход.
    if (playerTurnEnded && roomInfo.questState) {
        roomInfo.questState.playerTurnSerials ??= {};
        roomInfo.questState.claimedTurns ??= {};
        const nextPlayerID = Number(gameSettings.playerOrder[nextPlayerIndex]);
        const serialKey = String(nextPlayerID);
        roomInfo.questState.playerTurnSerials[serialKey] = Math.max(0, Number(roomInfo.questState.playerTurnSerials[serialKey]) || 0) + 1;
    }
    // В массиве первое место имеет индекс 0, а в записи хода номер 1. Поэтому прибавляем единицу.
    roomInfo.gameState.activePlayer = nextPlayerIndex + 1;
    // Фазы, в отличие от игроков, нумеруются прямо с нуля.
    roomInfo.gameState.activePhase = phaseOrder.indexOf(nextPhase);
    // Если указанной фазы нет в расписании, возвращаемся к его началу.
    if (roomInfo.gameState.activePhase < 0) roomInfo.gameState.activePhase = nextPhase;
    // Если игрок закончил ход, начинаем для следующего игрока отдельную запись действий с пустой историей.
    if (playerTurnEnded) roomInfo.activeTurn = {
        // Новому игроку нужна чистая история, чтобы расходы и действия предшественника не ограничивали его ход.
        hire: [], move: [], attack: [], balance: [], moveOccurred: false,
        playerID: gameSettings.playerOrder[nextPlayerIndex],
        stateHire: {}, stateMove: {}, stateAttack: {}, stateBalance: {}
    };
    // При смене фазы того же игрока сохраняем историю. Если её ещё нет, создаём пустые списки.
    else roomInfo.activeTurn ??= { hire: [], move: [], attack: [], balance: [] };
    // Снимок прежней фазы уже нельзя применять к текущей.
    delete roomInfo.activeTurn.phaseUndoSnapshot;
    delete roomInfo.activeTurn.phaseStartSnapshot;
    roomInfo.activeTurn.playerID = gameSettings.playerOrder[nextPlayerIndex];
    // Право двигаться и счётчики атак относятся к своей фазе. Обнуляем их при входе в неё.
    if (nextPhase === "move") roomInfo.activeTurn.moveOccurred = false;
    if (nextPhase === "attack") {
        roomInfo.activeTurn.attackOccurred = false;
        roomInfo.activeTurn.policeEscalationAttackCount = 0;
        roomInfo.activeTurn.policeEscalationTargets = [];
        roomInfo.activeTurn.policeAttackOccurred = false;
    }
    // Старые покупки не должны отнимать лимит нового найма.
    if (nextPhase === "hire") roomInfo.activeTurn.hire = [];
    else if (Array.isArray(roomInfo.activeTurn[nextPhase])) roomInfo.activeTurn[nextPhase] = [];
    // Расчёт баланса пропускает наблюдателей и выбывших. Проверяем не больше одного круга очереди.
    if (nextPhase === "balance") {
        const skipped = new Set((gameSettings.playerOrder ?? []).filter(id => !playingPlayerIDs.has(Number(id))
            || roomInfo.playersState.find(player => Number(player.id) === Number(id))?.eliminated).map(Number));
        // attempts — номер попытки при ограниченном переборе.
        for (let attempts = 0; attempts < gameSettings.playerOrder.length && skipped.has(Number(gameSettings.playerOrder[nextPlayerIndex])); attempts += 1) {
            // Если подходящий игрок находится дальше в очереди, продолжаем тот же круг.
            const following = gameSettings.playerOrder.findIndex((id, index) => index > nextPlayerIndex && !skipped.has(Number(id)));
            if (following >= 0) {
                nextPlayerIndex = following;
            // При переходе через конец очереди ищем первого оставшегося игрока и учитываем новый круг.
            } else {
                // first — первый подходящий элемент при обходе.
                const first = gameSettings.playerOrder.findIndex(id => !skipped.has(Number(id)));
                if (first < 0) return false;
                if (nextPlayerIndex >= first) roomInfo.gameState.turnNumber += 1;
                nextPlayerIndex = first;
            }
            // Сохраняем и место в очереди для сервера, и личный номер для истории действий.
            roomInfo.gameState.activePlayer = nextPlayerIndex + 1;
            roomInfo.activeTurn.playerID = Number(gameSettings.playerOrder[nextPlayerIndex]);
        }
    }
    // События полиции могут изменить карту ещё до того, как игрок увидит новую фазу.
    if (nextPhase === "police") await resolvePolicePhase(roomInfo);
    // При смене фазы для каждой территории снова делаем доступными всех её бандитов. Ничего не возвращаем.
    roomInfo.territoriesState.forEach(terr => {
        // Новую фазу гарнизон начинает с полным запасом доступных бандитов.
        terr.activeBandits = terr.bandits;
    });
    // Разделяем сообщения об уже состоявшихся освобождениях и вопросы, на которые ещё должен ответить игрок.
    let prisonReleaseChoices = [];
    // prisonEvents — аресты и освобождения для уведомления игроков.
    let prisonEvents = [];
    // Перед расчётом дохода проверяем сроки заключённых ходящего игрока. При необходимости приостанавливаем
    // расчёт до выбора места.
    if (nextPhase === "balance") {
        const nextPlayerID = gameSettings.playerOrder[nextPlayerIndex];
        // releaseResult — итоги освобождения и ещё не сделанные выборы.
        const releaseResult = releaseDuePrisoners(roomInfo, nextPlayerID);
        prisonReleaseChoices = releaseResult.choices;
        prisonEvents = releaseResult.events;
        if (prisonReleaseChoices.length) roomInfo.gameState.pendingPrisonRelease = prisonReleaseChoices;
    }
    // При переходе к новой фазе у каждого игрока вновь разрешаем действия командиров. Ничего не возвращаем.
    roomInfo.playersState.forEach(player => {
        // Командирам возвращается право на действие в новой фазе.
        if (player.boss) player.boss.active = true;
        // Каждому генералу возвращаем отметку активности на новую фазу. Отдельного результата нет.
        (player.generals ?? []).forEach(general => {
            general.active = true;
        })

    })

    // Отменить можно движение или наём. Сохраняем начало фазы до первого приказа игрока.
    if (["move", "hire"].includes(nextPhase)) {
        // phasePlayerID — номер игрока, которому принадлежит ход.
        const phasePlayerID = gameSettings.playerOrder[nextPlayerIndex];
        roomInfo.activeTurn.phaseStartSnapshot = makePhaseSnapshot(roomInfo, nextPhase, phasePlayerID);
    }

    // Клиентам нужны личный номер ходящего и название фазы, даже если сервер хранит позиции в расписании.
    let dataToSend = {
        roomID: roomInfo.id,
        activePlayer: typeof roomInfo.gameState.activePlayer === "number"
            ? gameSettings.playerOrder[roomInfo.gameState.activePlayer-1] : roomInfo.gameState.activePlayer,
        activePhase: typeof roomInfo.gameState.activePhase === "number"
            ? gameSettings.phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase,
        // По прежнему игроку и фазе экраны закрывают старые действия и показывают события перехода.
        policeLevel: roomInfo.gameState.policeLevel,
        completedPlayerID,
        completedPhase: phaseName,
        prisonEvents
    }

    // Доход можно начислить, только когда известно, кто вернулся из тюрьмы и будет получать зарплату.
    if (dataToSend.activePhase === "balance" && !prisonReleaseChoices.length) {
        dataToSend.balance = updatePlayerBalance(dataToSend.activePlayer, dataToSend.roomID);
        const player = roomInfo.playersState.find(p => Number(p.id) === Number(dataToSend.activePlayer));
        player.balance = dataToSend.balance;
        // При нехватке денег считаем, сколько бандитов реально можно убрать с принадлежащих игроку участков.
        if (dataToSend.balance.moneyShortfall > 0) {
            // В available учитываем бандитов только на своих землях. Функция отбора сравнивает владельца с номером игрока,
            // затем складываем отряды.
            const available = roomInfo.territoriesState.filter(t => Number(t.owner) === Number(dataToSend.activePlayer))
                .reduce((sum, t) => sum + Math.max(0, Number(t.bandits) || 0), 0);
            // К неоплаченным добавляем ещё половину с округлением вверх. Например, за троих неоплаченных получится пять
            // потерь, если на карте столько есть.
            const unpaid = Number(dataToSend.balance.unpaidBandits) || 0;
            // За каждого неоплаченного бандита снимаем его и ещё половину от общего числа неоплаченных, округляя добавку
            // вверх. Для трёх получится 3 + 2 = 5.
            const needed = unpaid + Math.ceil(unpaid / 2);
            // Нельзя снять больше бандитов, чем есть на карте. Берём меньшее из двух чисел.
            const required = Math.min(needed, available);
            // Если есть кого снять, игрок сам выбирает гарнизоны. До окончания выбора сохраняем итоговую сумму денег.
            if (required > 0) {
                // Запоминаем, кто и в какой комнате должен снять бандитов, сколько осталось снять и какой баланс будет после
                // этого.
                roomInfo.gameState.pendingWageLoss = { roomID: Number(roomInfo.id), playerID: Number(dataToSend.activePlayer), remaining: required,
                    moneyAfter: dataToSend.balance.playerMoney };
                dataToSend.wageLoss = structuredClone(roomInfo.gameState.pendingWageLoss);
            } else player.balance.playerMoney = 0;
        }

        
    }


    // После полного хода сохраняем положение партии целиком, чтобы к нему можно было вернуться после перезапуска.
    if (playerTurnEnded) {
        // checkpoint — состояние, от которого продолжается обработка.
        const checkpoint = {
            gameState: roomInfo.gameState,
            activeTurn: roomInfo.activeTurn,
            playersState: roomInfo.playersState,
            territoriesState: roomInfo.territoriesState,
            // Если колода уже создана, сохраняем вместе с партией и состояние квестов.
            ...(roomInfo.questState ? { questState: roomInfo.questState } : {})
        };
        // В конце личного хода сохраняем контрольную копию всей партии в таблице комнат.
        const saved = await writeDatabaseObject("rooms", "id", roomInfo.id, checkpoint);
        // Ошибка записи видна в журнале сервера. Уже проведённый ход эта строка не отменяет.
        if (!saved) console.error(`[GAME] Could not save completed player turn for room ${roomInfo.id}.`);
    }

    // Для рассылки сравниваем нынешнее состояние с копией до перехода. Клиенту отправим только изменения.
    dataToSend.roomDelta = {
        // Игроки получают отличия от снимка перед переходом. Баланс уже передан отдельно, поэтому вторую копию не
        // отправляем.
        gameState: changedGameState(phaseRollback.gameState, roomInfo.gameState),
        players: changedRecords(phaseRollback.playersState, roomInfo.playersState,
            dataToSend.balance ? new Set(["balance"]) : new Set()),
        territories: changedRecords(phaseRollback.territoriesState, roomInfo.territoriesState),
        activeTurn: publicActiveTurn(roomInfo.activeTurn)
    };
    // Все узнают о новой фазе. Вопрос о размещении освобождённых получает только тот, кто должен ответить.
    sendALL_roomUPD("nextPhase", dataToSend);
    if (prisonReleaseChoices.length) {
        // chooserID — номер игрока, который должен сделать выбор.
        const chooserID = Number(dataToSend.activePlayer);
        const choices = prisonReleaseChoices.filter(choice => Number(choice.playerID) === chooserID);
        sendToPlayer(chooserID, { command: "policeReleaseChoice", roomID: roomInfo.id, choices });
        return;
    }
    //console.log(roomInfo);

}

// По просьбе об отмене ставит восстановление фазы в очередь и возвращает результат обработки.
export async function client_undoLastPhase(socket, requestData = {}) {
    // Восстановление не должно пересекаться с другими изменениями той же комнаты.
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(requestData.roomID);
    return withRoomStateLock(roomID, () => undoLastPhaseLocked(playerID, roomID));
}

// Когда очередь дошла до отмены, проверяет права и снимок, восстанавливает состояние и сообщает об этом
// игрокам. При отказе возвращает признак отправки причины.
async function undoLastPhaseLocked(playerID, roomID) {
    // Все причины отказа отправляем только автору команды, чтобы его ошибка не открыла окно у остальных.
    const roomInfo = roomsDB.get(roomID);
    // При невозможной отмене отправляет причину инициатору. Возвращает признак отправки.
    const reject = text => sendToPlayer(playerID, { command: "battleError", text });
    // Возвращать игру к началу фазы вправе только администратор действующей комнаты.
    if (!roomInfo || !playerID) return reject("Комната или игрок не найдены.");
    if (Number(roomInfo.adminPlayerID) !== playerID) return reject("Отменить фазу может только администратор комнаты.");
    // Отмена не должна стирать победу или возвращать карту в состояние до незаконченного боя либо переговоров.
    if (roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return reject("В завершённой игре нельзя отменить фазу.");
    if (activeBattles.has(roomID) || roomInfo.activeTurn?.activeBattle || roomInfo.activeTurn?.pendingDoubleAttack) {
        return reject("Сначала завершите бой или переговоры о двойной атаке.");
    }

    // Нужна сохранённая точка начала движения или найма. Другие фазы этот механизм не восстанавливает.
    const snapshot = roomInfo.activeTurn?.phaseStartSnapshot;
    if (!snapshot || !["move", "hire"].includes(snapshot.phase)) {
        return reject("Сейчас нет активной фазы движения или найма, которую можно отменить.");
    }
    // Сначала завершаем обязательный выбор. После отката его варианты могли бы указывать на уже чужие участки.
    if (roomInfo.gameState?.pendingPrisonRelease?.length || roomInfo.gameState?.pendingWageLoss?.playerID) {
        return reject("Сначала завершите текущий выбор освобождения или потерь.");
    }

    // Узнаём, какая фаза и чей ход активны сейчас, чтобы сопоставить их со снимком.
    const phaseOrder = roomInfo.gameSettings?.phaseOrder ?? [];
    const currentPhase = typeof roomInfo.gameState?.activePhase === "string"
        ? roomInfo.gameState.activePhase : phaseOrder[Number(roomInfo.gameState?.activePhase)];
    const activePlayerID = typeof roomInfo.gameState?.activePlayer === "number"
        ? Number(roomInfo.gameSettings?.playerOrder?.[roomInfo.gameState.activePlayer - 1])
        : Number(roomInfo.gameState?.activePlayer);
    // Старый снимок нельзя применить к следующему ходу, даже если название фазы совпадает.
    if (currentPhase !== snapshot.phase || activePlayerID !== Number(snapshot.playerID)) {
        return reject("Можно отменить только текущую фазу до перехода к следующей.");
    }

    // Сравниваем славу каждого с началом фазы. Отмена не должна лишать игрока уже полученной награды.
    const snapshotPlayers = new Map((snapshot.playersState ?? []).map(player => [Number(player.id), player]));
    // В gloryChanged отмечаем, изменились ли очки хотя бы у одного игрока с момента снимка.
    const gloryChanged = (roomInfo.playersState ?? []).some(player =>
        // Для каждого игрока сравниваем текущую славу с очками из снимка по его номеру. Разные числа дают true.
        (Number(player.gloryPoints) || 0) !== (Number(snapshotPlayers.get(Number(player.id))?.gloryPoints) || 0));
    if (gloryChanged) return reject("После этой фазы уже начислена слава; отмена недоступна.");

    // Сохраняем текущие значения для сравнения с восстановленными. Клиенту понадобится разница в обе стороны.
    const beforeUndo = {
        gameState: structuredClone(roomInfo.gameState),
        playersState: structuredClone(roomInfo.playersState),
        territoriesState: structuredClone(roomInfo.territoriesState)
    };

    // Восстанавливаем ход из отдельной копии. Исходный снимок остаётся пригодным для следующей отмены.
    const restoredActiveTurn = structuredClone(snapshot.activeTurn ?? {});
    delete restoredActiveTurn.phaseUndoSnapshot;
    delete restoredActiveTurn.phaseStartSnapshot;
    // Возвращаем карту, игроков и сведения о ходе к одному моменту. Задания восстанавливаем, если они были в
    // снимке.
    const restored = {
        gameState: structuredClone(snapshot.gameState),
        activeTurn: restoredActiveTurn,
        playersState: structuredClone(snapshot.playersState),
        territoriesState: structuredClone(snapshot.territoriesState)
    };
    if (Object.hasOwn(snapshot, "questState")) restored.questState = structuredClone(snapshot.questState);
    Object.assign(roomInfo, restored);
    syncPrisonSlots(roomInfo.playersState);
    roomInfo.activeTurn.phaseStartSnapshot = makePhaseSnapshot(roomInfo, snapshot.phase, snapshot.playerID);

    // После отмены экрану нужны восстановленные игрок и фаза, чтобы включить правильные кнопки.
    const activePhase = typeof roomInfo.gameState.activePhase === "number"
        ? phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase;
    const activePlayer = typeof roomInfo.gameState.activePlayer === "number"
        ? roomInfo.gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    // Рассылаем отличия от положения перед отменой. Все участники увидят восстановленные деньги и фигуры.
    await sendALL_roomUPD("phaseUndo", { roomID, undonePhase: snapshot.phase, activePhase, activePlayer,
        policeLevel: roomInfo.gameState.policeLevel,
        // Указываем, какие поля у игроков, территорий и самой партии клиент должен восстановить после отмены.
        roomDelta: {
            gameState: changedGameState(beforeUndo.gameState, roomInfo.gameState),
            players: changedRecords(beforeUndo.playersState, roomInfo.playersState),
            territories: changedRecords(beforeUndo.territoriesState, roomInfo.territoriesState),
            activeTurn: publicActiveTurn(roomInfo.activeTurn)
        } });
    // Личные карточки заданий отправляем каждому отдельно. Они не входят в общее сообщение комнате.
    if (roomInfo.questState) {
        const { sendPlayerQuestHand } = await import("./serverQuests.js");
        for (const player of roomInfo.playersState ?? []) sendPlayerQuestHand(player.id, roomID);
    }
}

// После выбора территории для освобождённых возвращает бойцов на карту и продолжает расчёт баланса.
export async function client_choosePrisonRelease(socket, requestData) {
    // Право разместить освобождённых связано с учётной записью, которой принадлежит отряд.
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(Number(requestData.roomID));
    if (roomInfo && !(roomInfo.gameSettings.playingPlayerIDs ?? roomInfo.gameSettings.playerOrder).map(Number).includes(playerID)) return sendToPlayer(playerID, { command: "battleError", text: "Вы отключены от игры администратором." });
    // В choice ищем ожидаемое решение именно этого игрока. Оно подходит только при совпадении остальных данных об
    // аресте.
    const choice = roomInfo?.gameState?.pendingPrisonRelease?.find(item => Number(item.playerID) === playerID
        // Сверяем тип фигуры и номер рейда. Номера сравниваем как текст.
        && item.kind === requestData.kind && String(item.raidID) === String(requestData.raidID)
        // Если освобождается генерал, проверяем ещё и его личный номер, чтобы не перепутать двух генералов из одного
        // рейда.
        && (requestData.kind !== "general" || String(item.generalId) === String(requestData.generalId)));
    // Даже при ручной отправке команды можно выбрать только один из участков, предложенных при освобождении.
    const territoryID = Number(requestData.territoryID);
    if (!choice || !choice.options.map(Number).includes(territoryID)) {
        return sendToPlayer(playerID, { command: "battleError", text: "Эта территория недоступна для освобождения." });
    }
    // В карточке игрока меняется положение командиров, в записи территории численность гарнизона.
    const player = roomInfo.playersState.find(item => Number(item.id) === playerID);
    const territory = roomInfo.territoriesState.find(item => Number(item.id) === territoryID);
    // Вернувшийся босс получает место на карте и право действовать.
    if (choice.kind === "boss") {
        player.boss.pos = territoryID;
        player.boss.active = true;
        delete player.boss.inPrison;
        // С боссом выходят задержанные вместе с ним бандиты. Они сразу доступны для движения.
        territory.bandits = (Number(territory.bandits) || 0) + (Number(choice.bandits) || 0);
        territory.activeBandits = (Number(territory.activeBandits) || 0) + (Number(choice.bandits) || 0);
        if (Number(choice.bandits) > 0) choice.releasedBandits = Number(choice.bandits);
        // Ищем соседей места возвращения босса. Они понадобятся, если генерал не сможет встать рядом с ним на тот же
        // участок.
        const map = [...mapsDB.values()].find(item => item.name === String(roomInfo.map) || String(item.id) === String(roomInfo.map));
        const bossMapTerritory = map?.territories?.find(item => Number(item.id) === territoryID);
        // Считаем только уже размещённых генералов. Остальные могут потребовать ещё одного решения игрока.
        let releasedGenerals = 0;
        // generalId — номер генерала, чтобы отличить его от остальных.
        for (const generalId of choice.generalIds ?? []) {
            const general = (player.generals ?? []).find(item => String(item.id) === String(generalId));
            if (!general) continue;
            // Если на участке нет другого генерала, освободившийся генерал может остаться с боссом.
            if (!(player.generals ?? []).some(item => item !== general && Number(item.pos) === territoryID)) {
                general.pos = territoryID;
                general.active = true;
                delete general.inPrison;
                releasedGenerals += 1;
                continue;
            }
            // Иначе ищем подходящее место по соседству. Когда выбор есть, задаём вопрос отдельно для этого генерала.
            const neighbors = (bossMapTerritory?.neighbors ?? bossMapTerritory?.near ?? []).map(Number);
            const options = roomInfo.territoriesState.filter(item => neighbors.includes(Number(item.id))
                && Number(item.owner) === playerID
                && !(player.generals ?? []).some(other => other !== general && Number(other.pos) === Number(item.id)));
            if (options.length) roomInfo.gameState.pendingPrisonRelease.push({ playerID, raidID: choice.raidID,
                kind: "general", generalId, options: options.map(item => Number(item.id)) });
            // Если места нет даже поблизости, игрок теряет генерала. В число вернувшихся он не попадает.
            else player.generals = player.generals.filter(item => item !== general);
        }
        choice.releasedGenerals = releasedGenerals;
    // Здесь игрок отвечает на отдельный вопрос о генерале. Перемещаем именно того, кто указан в записи
    // освобождения.
    } else {
        const general = (player.generals ?? []).find(item => String(item.id) === String(choice.generalId));
        if (!general) return;
        general.pos = territoryID;
        general.active = true;
        delete general.inPrison;
    }
    roomInfo.gameState.pendingPrisonRelease = roomInfo.gameState.pendingPrisonRelease.filter(item => item !== choice);
    // Аресты разных облав хранятся отдельно. Обновляем только ту группу, из которой сейчас вышли фигуры.
    const batch = player.prisoners?.find(item => String(item.raidID) === String(choice.raidID));
    if (batch) {
        // После выхода босса в группе могут остаться генералы, которым ещё предстоит выбрать место.
        if (choice.kind === "boss") {
            batch.boss = false;
            batch.bandits = 0;
            batch.generalIds = roomInfo.gameState.pendingPrisonRelease
                .filter(item => item.raidID === choice.raidID && item.kind === "general")
                .map(item => item.generalId);
        }
        // После размещения последнего заключённого пустая запись облавы больше не нужна.
        else batch.generalIds = (batch.generalIds ?? []).filter(id => String(id) !== String(choice.generalId));
        if (!batch.boss && !batch.bandits && !batch.generalIds?.length) player.prisoners = player.prisoners.filter(item => item !== batch);
    }
    const slotChanges = syncPrisonSlots(roomInfo.playersState);
    const updatedPlayers = new Map(slotChanges.map(owner => [owner.id, { id: owner.id, prisonSlot: owner.prisonSlot }]));
    updatedPlayers.set(player.id, { ...updatedPlayers.get(player.id), id: player.id, boss: player.boss,
        generals: player.generals, prisoners: player.prisoners });
    sendALL_roomUPD("prisonRelease", { roomID: roomInfo.id,
        prisonEvents: [{ action: "released", playerID, playerName: player.name,
            bandits: choice.kind === "boss" ? Number(choice.releasedBandits) || 0 : 0,
            generals: choice.kind === "boss" ? Number(choice.releasedGenerals) || 0 : 1,
            boss: choice.kind === "boss" }],
        players: [...updatedPlayers.values()],
        // При выходе босса нужно дополнительно обновить сведения о территории.
        territories: choice.kind === "boss"
            ? [{ id: territory.id, bandits: territory.bandits, activeBandits: territory.activeBandits }]
            : [] });
    // При нескольких освобождениях показываем следующий вопрос тому же игроку до расчёта денег.
    const nextChoice = roomInfo.gameState.pendingPrisonRelease.find(item => Number(item.playerID) === playerID);
    if (nextChoice) {
        sendToPlayer(playerID, { command: "policeReleaseChoice", roomID: roomInfo.id,
            choices: roomInfo.gameState.pendingPrisonRelease.filter(item => Number(item.playerID) === playerID) });
        return;
    }
    roomInfo.gameState.pendingPrisonRelease = [];
    // Теперь известна полная численность отряда. Вернувшиеся участвуют в расчёте нового баланса.
    const balance = updatePlayerBalance(playerID, roomInfo.id);
    const receivingPlayer = roomInfo.playersState.find(item => Number(item.id) === playerID);
    receivingPlayer.balance = balance;
    sendALL_roomUPD("nextPhase", { roomID: roomInfo.id, activePlayer: playerID, activePhase: "balance",
        policeLevel: roomInfo.gameState.policeLevel, balance,
        // Для остальных клиентов убираем поле ожидания освобождения, чтобы они перешли к актуальному состоянию.
        roomDelta: { gameState: { changes: {}, unset: ["pendingPrisonRelease"] }, players: [], territories: [], activeTurn: publicActiveTurn(roomInfo.activeTurn) } });
}


// В начале расчёта находит комнату в памяти и возвращает финансовую сводку игрока.
export function updatePlayerBalance(PlayerID, roomID)    {
    // Берём состояние этой комнаты в памяти, чтобы в расчёт попали последние изменения гарнизонов.
    let roomInfo = readMemoryValue(roomsDB, "id", roomID, "*");
    return calculatePlayerBalance(roomInfo, PlayerID);
}

// Для фазы баланса считает доходы, содержание армии, остаток денег и нехватку зарплаты. Возвращает расчёт без
// списания фигур с карты.
export function calculatePlayerBalance(roomInfo, PlayerID) {
    // Из карточки владельца понадобятся деньги и командиры. Доход от владений считаем отдельно по карте.
    let playerInfo = roomInfo.playersState.find(p => Number(p.id) === Number(PlayerID));

    // В playerGenerals храним число генералов из списка игрока для расчёта их содержания.
    let playerGenerals = playerInfo.generals.length;
    // playerMoney — деньги перед расчётом. Сначала ищем их в балансе, потом в старом поле money, иначе берём ноль.
    let playerMoney = Number(playerInfo.balance?.playerMoney ?? playerInfo.money ?? 0);
    // В playerBandits сложим бандитов со своих территорий и из тюрьмы, им всем нужна зарплата.
    let playerBandits = 0;
    // В playerTerritories посчитаем свои территории для начисления дохода.
    let playerTerritories = 0;
    // В playerMonopoly посчитаем только районы, которыми игрок владеет целиком.
    let playerMonopoly = 0;

    // В regions для каждого района храним два счётчика, всего территорий и сколько из них наши.
    const regions = new Map();

    // Для каждой территории считаем вклад в размер района и владения игрока. Итоги накапливаются в счётчиках,
    // возвращать их из обхода не нужно.
    roomInfo.territoriesState.forEach(territory => {
        // Территории одного района нужно считать вместе, чтобы отличить полное владение от частичного.
        const region = territory.region;

        // У каждого района свой счёт участков и дохода. Начинаем его только при первой встрече района.
        if (!regions.has(region)) {
            // При первой встрече района оба счётчика равны нулю.
            regions.set(region, { total: 0, owned: 0 });
        }

        // Одну и ту же группу дополняем при каждом следующем участке района.
        const group = regions.get(region);
        // Считаем каждую территорию района независимо от владельца.
        group.total += 1;

        // Чужой участок влияет на размер района, но доход и жалованье от него этому игроку не принадлежат.
        if (Number(territory.owner) === Number(PlayerID)) {
            // Добавляем одно владение к числу земель игрока.
            playerTerritories += 1;
            // Добавляем всех бандитов этого владения к числу получателей зарплаты.
            playerBandits += territory.bandits;
            // Эта территория идёт и в счётчик своих земель внутри района.
            group.owned += 1;
        }
    });
    // Отдельно добавляем арестованных бандитов каждой группы. На карте их уже нет.
    for (const batch of playerInfo.prisoners ?? []) playerBandits += Number(batch.bandits) || 0;

    // После обхода карты уже видно, где игрок собрал весь район и заслужил надбавку.
    for (const group of regions.values()) {
        // Если в непустом районе все территории наши, за него положен бонус монополии.
        if (group.total > 0 && group.owned === group.total) {
            // Увеличиваем число монополий на одну за весь район.
            playerMonopoly += 1;
        }
    }

    // Правила этой комнаты задают стоимость людей и доходы. Эти же цифры показываем в окне баланса.
    let priceInfo = {
        territoriesPrice: roomInfo.gameSettings.prices.territoriesPrice,
        monopolyPrice: roomInfo.gameSettings.prices.monopolyPrice,
        generalsPrice: roomInfo.gameSettings.prices.generalsPrice,
        banditsPrice: roomInfo.gameSettings.prices.banditsPrice
    };

    // legalIncome — постоянные 200 единиц дохода за ход, даже если собственных земель нет.
    const legalIncome = 200;
    // В nonBanditChange складываем доходы с земель, бонусы районов, постоянный доход и ставку генералов за каждого.
    // Отрицательная ставка уменьшит сумму.
    const nonBanditChange = playerTerritories*priceInfo.territoriesPrice + playerMonopoly*priceInfo.monopolyPrice + legalIncome + playerGenerals*priceInfo.generalsPrice;
    // payPerBandit — стоимость зарплаты одного бандита без знака минус. Если ставка нулевая или не читается, берём
    // 20. Минимум равен 1.
    const payPerBandit = Math.max(1, Math.abs(Number(priceInfo.banditsPrice) || 20));
    // affordable — скольким хватит денег. Делим доступную сумму на зарплату и отбрасываем дробь. Например, 55 при
    // ставке 20 хватает на двоих. Ответ ограничен числом бандитов.
    const affordable = Math.min(playerBandits, Math.max(0, Math.floor((playerMoney + nonBanditChange) / payPerBandit)));
    // unpaidBandits — число бандитов без зарплаты. Из всего отряда вычитаем тех, кому можем заплатить.
    const unpaidBandits = Math.max(0, playerBandits - affordable);
    // playerMoneyNextMove — изменение денег за полный ход. Прибавляем ставку каждого бандита с её знаком к остальным
    // поступлениям и расходам.
    const playerMoneyNextMove = nonBanditChange + playerBandits*priceInfo.banditsPrice;
    // rawBalance — сколько осталось бы при оплате всех бойцов, даже если это число ниже нуля.
    const rawBalance = playerMoney + playerMoneyNextMove;
    // moneyShortfall — размер долга. При остатке −30 не хватает 30, при положительном остатке долг равен нулю.
    const moneyShortfall = Math.max(0, -rawBalance);
    // В playerMoneyAfterPayroll запишем фактический остаток в зависимости от того, всем ли хватило денег.
    const playerMoneyAfterPayroll = unpaidBandits > 0
        // Если на всех не хватает, оплачиваем только посильное число бандитов. Остаток ограничиваем снизу нулём.
        ? Math.max(0, playerMoney + nonBanditChange + affordable * priceInfo.banditsPrice)
        // Если денег хватило всем, используем полный расчёт, тоже без отрицательного остатка.
        : Math.max(0, rawBalance);

    // Собираем разбивку, чтобы игрок видел и остаток денег сейчас, и прогноз на следующий ход.
    let balanceInfo = {
        playerMoney: playerMoneyAfterPayroll,
        playerMoneyNextMove: playerMoneyNextMove,
        moneyShortfall,
        unpaidBandits,
        playerTerritories: playerTerritories,
        playerMonopoly: playerMonopoly,
        playerBandits: playerBandits,
        playerGenerals: playerGenerals,
        legalIncome,
    }
    

    // Этим расчётом пользуются и при начислении, и при обновлении прогноза после потерь.
    return balanceInfo;
}

// При нехватке зарплаты проверяет выбор территории, снимает одного бандита и после последнего выбора
// переводит игру дальше. При отказе может вернуть признак отправки сообщения, при обычном завершении
// отдельного значения нет.
export async function client_chooseWageLoss(socket, requestData = {}) {
    // Долг записан за конкретным игроком. Узнаём автора команды по соединению и сверяем с текущим расчётом
    // баланса.
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(Number(requestData.roomID));
    const pending = roomInfo?.gameState?.pendingWageLoss;
    const phase = typeof roomInfo?.gameState?.activePhase === "string" ? roomInfo.gameState.activePhase
        : roomInfo?.gameSettings?.phaseOrder?.[Number(roomInfo.gameState.activePhase)];
    // По журналу можно проверить, от кого пришёл выбор и к какому долгу он относился.
    console.info("[WAGE LOSS] Получен chooseWageLoss", { playerID, requestData, pending, phase, roomFound: Boolean(roomInfo) });
    // Запоздалое нажатие после закрытия долга не должно снять ещё одного бандита.
    if (!roomInfo || !pending || Number(pending.playerID) !== playerID || phase !== "balance") {
        return sendToPlayer(playerID, { command: "battleError", text: "Снятие бандитов сейчас не ожидается. Обновите состояние комнаты." });
    }
    // Учитываем только владения действующего игрока. Чужой гарнизон нельзя уменьшить в счёт собственного долга.
    if (!(roomInfo.gameSettings.playingPlayerIDs ?? roomInfo.gameSettings.playerOrder).map(Number).includes(playerID)) return sendToPlayer(playerID, { command: "battleError", text: "Вы отключены от игры администратором." });
    const territory = roomInfo.territoriesState.find(item => Number(item.id) === Number(requestData.territoryID));
    // ownedTerritories — владения рассматриваемого игрока.
    const ownedTerritories = roomInfo.territoriesState.filter(item => Number(item.owner) === playerID && Number(item.bandits) > 0);
    // После каждой потери заново находим самые большие гарнизоны. Лидеров по размеру может быть несколько.
    const maximumBandits = Math.max(0, ...ownedTerritories.map(item => Number(item.bandits) || 0));
    // maximumTerritories — территории с таким максимальным отрядом.
    const maximumTerritories = ownedTerritories.filter(item => Number(item.bandits) === maximumBandits);
    // В availableTerritories отберём самые большие отряды. При равенстве по возможности не даём дважды подряд
    // выбрать одно и то же место.
    const availableTerritories = maximumTerritories.length > 1
        && maximumTerritories.some(item => Number(item.id) !== Number(pending.lastTerritoryID))
        ? maximumTerritories.filter(item => Number(item.id) !== Number(pending.lastTerritoryID))
        : maximumTerritories;
    // Проверяем выбор по нынешней карте, даже если экран ещё подсвечивает старые варианты.
    if (!territory || !availableTerritories.some(item => Number(item.id) === Number(territory.id))) {
        return sendToPlayer(playerID, { command: "battleError", text: "Снимите одного бандита с доступной территории с наибольшим числом бандитов." });
    }
    // Снимаем по одному человеку за раз. После этого список самых больших гарнизонов может измениться.
    const requested = Number(requestData.bandits);
    if (requested !== 1 || Number(pending.remaining) < 1) {
        return sendToPlayer(playerID, { command: "battleError", text: "За один выбор можно снять ровно одного бандита." });
    }
    // В removed всегда единица. Даже при большом долге игрок выбирает место для снятия одного бандита за раз.
    const removed = 1;
    // Уменьшаем и численность, и доступный для движения запас. Потеря последнего бандита освобождает землю.
    territory.bandits = Math.max(0, Number(territory.bandits) - removed);
    territory.activeBandits = Math.max(0, (Number(territory.activeBandits) || 0) - removed);
    if (territory.bandits === 0) territory.owner = 0;
    // Запоминаем остаток долга и последний участок. Они влияют на допустимый следующий выбор.
    pending.remaining -= removed;
    pending.lastTerritoryID = Number(territory.id);
    // Деньги окончательно меняются после последней потери.
    const complete = pending.remaining <= 0;
    if (complete) {
        const player = roomInfo.playersState.find(item => Number(item.id) === playerID);
        player.balance.playerMoney = Number(pending.moneyAfter) || 0;
        // Меняется будущая зарплата, поэтому обновляем прогноз. Повторно начислять доход этого хода нельзя.
        const updated = calculatePlayerBalance({ ...roomInfo, playersState: roomInfo.playersState.map(item =>
            Number(item.id) === playerID ? { ...item, balance: { ...item.balance, playerMoney: 0 } } : item) }, playerID);
        player.balance.playerBandits = updated.playerBandits;
        player.balance.playerMoneyNextMove = updated.playerMoneyNextMove;
        delete roomInfo.gameState.pendingWageLoss;
    }
    sendALL_roomUPD("wageLoss", { roomID: roomInfo.id, playerID, territoryID: territory.id, removed,
        remaining: pending.remaining, lastTerritoryID: pending.lastTerritoryID, complete,
        territory: { id: territory.id, owner: territory.owner, bandits: territory.bandits, activeBandits: territory.activeBandits },
        playerBalance: complete ? roomInfo.playersState.find(item => Number(item.id) === playerID)?.balance ?? null : null });
    // Пока долг не погашен, игрок остаётся в фазе расчёта.
    if (complete) await advanceRoomPhase(roomInfo, "balance");
}

// При найме проверяет право хода, лимиты и деньги. Добавляет купленных бойцов, списывает стоимость и
// рассылает изменения. При отказе может вернуть признак отправки сообщения, при обычном завершении отдельного
// значения нет.
export async function client_requestHire(socket, requestData){
    //console.log(requestData);
    // Покупка во время боя изменила бы его исходный гарнизон. Ждём результата сражения.
    let playerID = getPlayerId(socket);
    if (activeBattles.has(Number(requestData.roomID))) { return sendToPlayer(playerID, { command: "battleError", code: "battleAlreadyActive", text: "Дождитесь завершения боя." }); }
    // Покупать подкрепление могут только участники этой партии.
    let roomInfo = await readMemoryValue(roomsDB, "id", Number(requestData.roomID), "*");
    //check if request ist ok - sicherheit
    if (!roomInfo) return sendToPlayer(playerID, { command: "battleError", text: "Комната не найдена." });
    const gameSettings = roomInfo.gameSettings;
    if (!(gameSettings.playingPlayerIDs ?? gameSettings.playerOrder).map(Number).includes(Number(playerID))) return sendToPlayer(playerID, { command: "battleError", text: "Вы отключены от игры администратором." });
    // По очереди и расписанию комнаты определяем, чей сейчас наём. Команду чужого или прошлого хода отклоняем.
    const activePlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    const activePhase = typeof roomInfo.gameState.activePhase === "number"
        ? gameSettings.phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase;
    if (Number(playerID) !== Number(activePlayerID) || activePhase !== "hire") {
        return sendToPlayer(playerID, { command: "errHire_Wrong_activePlayer", text: "Сейчас нельзя нанимать." });
    }
    // Игрок пополняет только свой гарнизон. Деньги списываются с карточки этого же владельца.
    const hireTerritory = roomInfo.territoriesState.find(t => Number(t.id) === Number(requestData.terrID));
    if (!hireTerritory || Number(hireTerritory.owner) !== Number(playerID)) { return sendToPlayer(playerID, { command: "errHire_Wrong_territoryOwner", text: "Вы не владеете этой территорией." });}

    let playerInfo = roomInfo.playersState.find(p => Number(p.id) === Number(playerID));
    if (!playerInfo) return sendToPlayer(playerID, { command: "battleError", text: "Игрок не найден в комнате." });
    // Для найма на месте должен стоять командир. Достаточно босса или генерала.
    const territoryID = Number(requestData.terrID);
    const hasGeneralHere = (playerInfo.generals ?? []).some(general => Number(general.pos) === territoryID);
    const hasBossHere = Number(playerInfo.boss?.pos) === territoryID;
    if (!hasGeneralHere && !hasBossHere) { return sendToPlayer(playerID, { command: "errHire_Wrong_territoryUnit", text: "You do not have a unit in this territory!" }); }

    // Число бандитов проверяем отдельно от желания нанять генерала. Отрицательная покупка могла бы вернуть
    // деньги.
    const hireBandits = Number(requestData.hireBandits);
    const hireGeneral = requestData.hireGeneral === true;
    if (!Number.isInteger(hireBandits) || hireBandits < 0) {
        return sendToPlayer(playerID, { command: "errHire_BadRequest", text: "Укажите корректное количество бандитов для найма." });
    }

    // Validate the same phase and territory caps shown by the client.
    roomInfo.activeTurn ??= { hire: [] };
    // История покупок нужна, чтобы не обойти лимит найма несколькими маленькими заказами.
    let hireArchive = roomInfo.activeTurn.hire ??= [];
    if (!Array.isArray(hireArchive)) hireArchive = roomInfo.activeTurn.hire = [];
    // Для каждой записи найма прибавляем купленных бандитов к общей сумме. totalHiredThisTurn нужен для лимита на
    // весь ход.
    const totalHiredThisTurn = hireArchive.reduce((sum, hire) => sum + (Number(hire?.bandits) || 0), 0);
    // Бандитов считаем на выбранной территории. Для генерала проверяем также, нанимал ли его игрок где-нибудь ещё
    // в этот ход.
    const banditsHiredHere = hireArchive
        .filter(hire => Number(hire?.terrID) === territoryID)
        .reduce((sum, hire) => sum + (Number(hire?.bandits) || 0), 0);
    const generalHiredHere = hireArchive.some(hire => Number(hire?.terrID) === territoryID && hire?.general === true);
    const generalAlreadyHiredThisTurn = hireArchive.some(hire => hire?.general === true);
    // Только что купленный генерал не даёт сразу расширить наём. Отдельно проверяем общий предел в два активных
    // генерала.
    const hasActiveGeneralHere = hasGeneralHere && !generalHiredHere;
    const activeGeneralCount = (playerInfo.generals ?? []).filter(general => general.pos !== null && general.pos !== undefined).length;
    const hasLessThan2Generals = activeGeneralCount < 2;
    // Генерала можно купить при боссе, без местного генерала, если на карте меньше двух генералов и в этот ход
    // генерала ещё не нанимали.
    const mayHireGeneral = hasBossHere && !hasGeneralHere && hasLessThan2Generals && !generalAlreadyHiredThisTurn;
    // Босс даёт 10 мест найма, действующий генерал ещё 5. Вместе они дают 15 на этой территории.
    const territoryBanditLimit = (hasBossHere ? 10 : 0) + (hasActiveGeneralHere ? 5 : 0);
    // maxBandits — меньшее из двух оставшихся разрешений на найм. Если лимит исчерпан, возвращаемся к нулю.
    const maxBandits = Math.max(0, Math.min(
        // Из общего лимита 15 вычитаем всех нанятых за этот ход.
        15 - totalHiredThisTurn,
        // Из местного лимита вычитаем только тех, кого наняли здесь.
        territoryBanditLimit - banditsHiredHere
    ));
    // Применяем оставшийся лимит участка до списания денег.
    if (hireBandits > maxBandits) {
        return sendToPlayer(playerID, { command: "errHire_TooManyBandits", text: `На этой территории сейчас можно нанять не более ${maxBandits} бандитов.` });
    }
    // Даже при достаточном запасе денег нельзя обойти ограничение на найм генерала.
    if (hireGeneral && !mayHireGeneral) {
        return sendToPlayer(playerID, { command: "errHire_GeneralUnavailable", text: "На этой территории сейчас нельзя нанять генерала." });
    }
    // Пустая покупка не должна попасть в историю найма.
    if (hireBandits === 0 && !hireGeneral) {
        return sendToPlayer(playerID, { command: "errHire_EmptyRequest", text: "Выберите генерала или хотя бы одного бандита для найма." });
    }

    // Цены используем как величину расхода. Знак списания учитывается отдельно.
    const banditPrice = Math.abs(Number(gameSettings.prices?.banditsPrice) || 0);
    // generalPrice — ставка за одного бойца этого вида.
    const generalPrice = Math.abs(Number(gameSettings.prices?.generalsPrice) || 0);
    // hireCost — разовая цена закупки. Складываем ставки всех бандитов и выбранного генерала и удваиваем. Например,
    // два бандита по 20 стоят 80.
    const hireCost = (hireBandits * banditPrice + Number(hireGeneral) * generalPrice) * 2;
    // Если у игрока ещё нет баланса, берём деньги из старого поля и начинаем с нулевого прогноза.
    playerInfo.balance ??= { playerMoney: Number(playerInfo.money) || 0, playerMoneyNextMove: 0 };
    // Покупку подтверждаем только при известном и достаточном остатке денег.
    const availableMoney = Number(playerInfo.balance.playerMoney ?? playerInfo.money) || 0;
    if (!Number.isFinite(availableMoney) || availableMoney < hireCost) {
        return sendToPlayer(playerID, { command: "hireError", text: "Недостаточно денег для выбранного найма." });
    }

    //HIRE
    // Подготавливаем сведения только о тех фигурах, которые действительно куплены.
    let dataToPush={};

    // Если куплен генерал, он появится в списке командиров игрока.
    if (hireGeneral) {
        playerInfo.generals.push({ pos: territoryID, active: true });
        dataToPush.general = true;
        // Сейчас снимаем двойную ставку за покупку генерала.
        playerInfo.balance.playerMoney -= generalPrice * 2;
        // На будущий ход в прогнозе учитываем одну ставку содержания генерала.
        playerInfo.balance.playerMoneyNextMove -= generalPrice;
    }

    // Новые бандиты увеличивают гарнизон и число доступных людей на выбранном участке.
    if (hireBandits > 0){
        let territory = hireTerritory;
        territory.bandits = (Number(territory.bandits) || 0) + hireBandits;
        territory.activeBandits = (Number(territory.activeBandits) || 0) + hireBandits;
        playerInfo.banditsHire = (Number(playerInfo.banditsHire) || 0) - hireBandits;
        dataToPush.bandits = hireBandits;
        // Списываем двойную ставку за каждого купленного бандита.
        playerInfo.balance.playerMoney -= hireBandits * banditPrice * 2;
        // Здесь прогноз уменьшается на одну ставку бандита независимо от числа нанятых в этом запросе.
        playerInfo.balance.playerMoneyNextMove -= banditPrice;

    }

    // Сохраняем покупку в истории фазы для следующей проверки лимита.
    if (Object.keys(dataToPush).length > 0){
        dataToPush.terrID= requestData.terrID;
        dataToPush.playerID = playerID;
        roomInfo.activeTurn.hire.push(dataToPush);
    }


     //update roomInfo in RAM

    // Экрану нужен баланс уже после покупки, чтобы следующая заявка учитывала расход.
    const updatedPlayer = roomInfo.playersState.find(pl => Number(pl.id) === Number(playerID));
    sendALL_roomUPD("hire", {
        roomID: roomInfo.id, playerID, terrID: territoryID,
        hireGeneral, hireBandits, balance: updatedPlayer.balance,
        phaseUndo: publicActiveTurn(roomInfo.activeTurn).phaseUndo ?? null
    });
}
