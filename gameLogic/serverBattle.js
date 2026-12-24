// Порядок боя от выбора противника до переноса потерь на карту. Бросок одного раунда считает battleEngine.js.
// Подключаем вычисление отпечатков паролей и генерацию случайных значений из node:crypto.
import { randomUUID } from "node:crypto";
// Участники отвечают каждый через своё соединение, а изменения боя должны увидеть все в комнате.
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { activeBattles, mapsDB, publicBattleState, roomsDB, updateMemoryValue } from "../serverMemory.js";
import { sendALL_roomUPD, publicActiveTurn } from "./serverLoginRequest.js";
// За броски и потери отвечает отдельный расчёт. Здесь решаем, в какой момент его запускать.
import { attackerDamage, rollBattleRound } from "./battleEngine.js";
// Один итог боя может одновременно закончить фазу, изменить славу и выполнить условия заданий. Для проверки
// оставляем запись в журнале.
import { advanceRoomPhase } from "./serverGameLogic.js";
import { awardGlory } from "./glory.js";
import { sendQuestEvidence, noteTerritoryCapture } from "./serverQuests.js";
import { logRoom, roomActorName } from "../roomLogger.js";
import { syncPrisonSlots } from "./serverPrisonSlots.js";

// При сравнении номеров возвращает число, чтобы запись цифрами и число совпадали.
const numericId = value => Number(value);
// Если оба соперника одновременно нажмут кнопку, за один раунд всё равно должен пройти только один расчёт.
const roundsInProgress = new Set();
// Запоминаем уже разосланные итоги, чтобы один бой не появился в журнале дважды.
const sentRoundResults = new Set();

// При атаке увеличивает счётчик нападений, влияющих на напряжение полиции. Значение не возвращает.
function incrementPoliceEscalationAttackCount(activeTurn, territoryID) {
    // У старых ходов есть только отметка о нападении. Считаем её одной атакой, если точное количество ещё не
    // записывали.
    const storedCount = Number(activeTurn.policeEscalationAttackCount);
    const previousCount = Number.isFinite(storedCount)
        ? Math.max(0, storedCount)
        : Number(Boolean(activeTurn.attackOccurred));
    // Каждое новое нападение за этот ход может повысить напряжение полиции.
    activeTurn.policeEscalationAttackCount = previousCount + 1;
    (activeTurn.policeEscalationTargets ??= []).push(Number(territoryID));
}

// После мирного отступления исключает нападение из расчёта напряжения полиции. Значение не возвращает.
function suppressPeacefulRetreatPoliceEscalation(roomInfo) {
    // Восстанавливаем число нападений за весь ход, в том числе из старого формата с одной отметкой.
    const activeTurn = roomInfo.activeTurn ?? (roomInfo.activeTurn = {});
    // storedCount — сохранённый счётчик атак для расчёта напряжения.
    const storedCount = Number(activeTurn.policeEscalationAttackCount);
    const previousCount = Number.isFinite(storedCount)
        ? Math.max(0, storedCount)
        : Number(Boolean(activeTurn.attackOccurred));
    // Мирный исход снимает только эту атаку. Остальные нападения того же хода по-прежнему учитываются.
    activeTurn.policeEscalationAttackCount = Math.max(0, previousCount - 1);
    activeTurn.policeEscalationTargets?.pop();
}

// Для сообщения о бое возвращает сведения о комнате, которые увидят игроки.
function clientRoomState(roomInfo) {
    // Экрану нужны номера игроков и названия фаз. Меняем копию, чтобы на сервере сохранились позиции в очереди.
    const gameState = { ...roomInfo.gameState };
    // Порядок фаз и участников берём у этой комнаты, поскольку у разных столов он может различаться.
    const gameSettings = roomInfo.gameSettings;
    // После переподключения игрок должен увидеть незаконченный бой, даже если его данные остались только в ходе.
    const activeBattle = activeBattles.get(numericId(roomInfo.id)) ?? roomInfo.activeTurn?.activeBattle ?? null;
    // По номеру шага в правилах комнаты находим название фазы, от которого зависит набор кнопок.
    gameState.activePhase = typeof gameState.activePhase === "number"
        ? (gameSettings.phaseOrder?.[gameState.activePhase] ?? gameState.activePhase) : gameState.activePhase;
    // Первый ходящий имеет номер позиции 1, а в списке стоит под индексом 0. На экран передаём его личный номер.
    gameState.activePlayer = typeof gameState.activePlayer === "number"
        ? (gameSettings.playerOrder?.[gameState.activePlayer - 1] ?? gameState.activePlayer) : gameState.activePlayer;
    // Игрокам нужны данные той же комнаты и карты, на которой сейчас идёт бой.
    return {
        roomID: roomInfo.id,
        roomName: roomInfo.name,
        roomMap: roomInfo.map,
        gameState,
        // Вместе с расположением сил передаём лишь те сведения о ходе, которые нужны для доступных действий и окна
        // боя.
        gameSettings,
        adminPlayerID: roomInfo.adminPlayerID ?? null,
        playersState: roomInfo.playersState,
        territoriesState: roomInfo.territoriesState,
        activeTurn: publicActiveTurn(roomInfo.activeTurn),
        activeBattle: activeBattle ? { status: activeBattle.status } : null
    };
}

// При изменении боя рассылает событие и доступное игрокам состояние. После завершения не передаёт вызывающему
// коду отдельного результата.
async function broadcastBattle(roomInfo, battle, event) {
    // Уведомления о готовности могут повторяться. Для итогов сохраняем ключ из боя, события и раунда.
    // Ограничиваем историю, чтобы завершённые бои не занимали память бесконечно.
    if (event === "roundComplete" || event === "battleComplete") {
        const resultKey = `${battle.id}:${event}:${battle.rounds?.length ?? 0}`;
        if (sentRoundResults.has(resultKey)) return;
        sentRoundResults.add(resultKey);
        if (sentRoundResults.size > 1000) sentRoundResults.delete(sentRoundResults.values().next().value);
    }
    // Экрану нужны номер комнаты, причина обновления и доступная игрокам часть боя. Этого хватает, чтобы выбрать
    // окно и показать последние броски.
    const update = {
        roomID: roomInfo.id,
        event,
        battle: publicBattleState(battle)
    };
    // Начало боя закрывает возможность отменить прежнее действие на карте.
    if (event === "battleStarted") update.phaseUndo = null;
    // После боя и при спасении босса игроку нужна новая карта с уже изменившимися владениями.
    if (event === "battleComplete" || event === "bossRetreatChoices") update.roomState = clientRoomState(roomInfo);
    // Участники и наблюдатели одной комнаты должны увидеть одинаковую стадию боя.
    await sendALL_roomUPD("attack", update);
}

// Между решениями участников сохраняет бой в текущем ходе. Возвращает результат обновления памяти.
async function saveActiveBattle(roomInfo, battle) {
    // Запись по номеру комнаты помогает быстро найти бой при следующей команде. Копия в ходе нужна при
    // восстановлении экрана. По завершении убираем обе ссылки, иначе новый бой окажется заблокирован.
    const activeTurn = { ...(roomInfo.activeTurn ?? {}) };
    if (battle && battle.status !== "complete") {
        activeBattles.set(numericId(roomInfo.id), battle);
        activeTurn.activeBattle = battle;
    } else {
        activeBattles.delete(numericId(roomInfo.id));
        delete activeTurn.activeBattle;
    }
    roomInfo.activeTurn = activeTurn;
    return updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", activeTurn);
}

// При поиске соседей возвращает карту по точному названию, номеру или сокращённому имени. Если ничего не
// найдено, возвращает null.
function mapForRoom(roomInfo) {
    // У одной карты бывают разные имена для вариантов изображения. Сначала ищем точное совпадение, затем пробуем
    // базовое имя, чтобы взять связи между территориями.
    const roomMapName = String(roomInfo.map);
    // При сопоставлении карт возвращает название без служебной части имени файла.
    const normalize = value => String(value).replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    return [...mapsDB.values()].find(map => map.name === roomMapName || String(map.id) === roomMapName)
        ?? [...mapsDB.values()].find(map => normalize(map.name) === normalize(roomMapName))
        ?? null;
}

// Для проверки хода возвращает территорию с нужным номером либо undefined.
function getTerritory(roomInfo, territoryId) {
    // Номер участка на карте может не совпадать с его местом в списке.
    return roomInfo.territoriesState.find(territory => numericId(territory.id) === numericId(territoryId));
}

// Для расчёта боя возвращает игрока с нужным номером либо undefined.
function getPlayer(roomInfo, playerId) {
    // Ищем по постоянному номеру. Место игрока в очереди может измениться.
    return roomInfo.playersState.find(player => numericId(player.id) === numericId(playerId));
}

// В начале боя записывает в журнал участников, направление атаки и составы. Значение не возвращает.
function logBattleStarted(roomInfo, battle) {
    // Для журнала важно, кто и сколько сил отправил в самом начале. При совместном нападении показываем вклад
    // каждого, даже если один участник уже отступил.
    const contributors = battle.isDoubleAttack
        ? (battle.attacker.participants ?? []).map(item => ({
            playerID: Number(item.playerID), player: roomActorName(roomInfo, item.playerID),
            fromTerritory: Number(item.territoryID), bandits: Number(item.bandits) || 0,
            generals: item.generals?.length ?? 0, boss: Boolean(item.boss)
        }))
        : [{
            playerID: Number(battle.attackerID), player: roomActorName(roomInfo, battle.attackerID),
            fromTerritory: Number(battle.fromTerrID), bandits: Number(battle.initialAttacker?.bandits) || 0,
            generals: battle.initialAttacker?.generals?.length ?? 0, boss: Boolean(battle.initialAttacker?.boss)
        }];
    // Сохраняем в журнале исходную цель и вид атаки, чтобы позже сопоставить их с результатом.
    logRoom(roomInfo.id, "ATTACK_STARTED", {
        battleID: battle.id, doubleAttack: Boolean(battle.isDoubleAttack), attackers: contributors,
        targetTerritory: Number(battle.toTerrID), targetOwnerID: Number(battle.targetOwnerBefore),
        targetOwner: roomActorName(roomInfo, battle.targetOwnerBefore)
    });
}

// После боя записывает в журнал итог, потери и сведения о сохранении. Значение не возвращает.
function logBattleResult(roomInfo, battle, completed, saved) {
    // При общей победе у территории будет один владелец, хотя в бою участвовали двое. Для защиты и ничьей нужны
    // отдельные подписи.
    const defenderID = battle.defender?.playerID ?? battle.defenderID ?? battle.targetOwnerBefore;
    const winner = completed.winner === "attacker"
        ? (battle.isDoubleAttack
            ? (battle.attacker.participants ?? []).map(item => roomActorName(roomInfo, item.playerID)).join(" + ")
            : roomActorName(roomInfo, battle.attackerID))
        : completed.winner === "defender" ? roomActorName(roomInfo, defenderID) : "Draw";
    // Сопоставляем прежнего хозяина с владельцем на итоговой карте. Число раундов и отметка о сохранении помогают
    // выяснить, почему игрок видит такой результат.
    const finalTerritory = roomInfo.territoriesState?.find(item => Number(item.id) === Number(battle.toTerrID));
    logRoom(roomInfo.id, "BATTLE_RESULT", {
        // В журнал записываем номер боя и различаем одного нападающего и двух союзников.
        battleID: battle.id, attackers: battle.isDoubleAttack
            ? (battle.attacker.participants ?? []).map(item => roomActorName(roomInfo, item.playerID))
            : [roomActorName(roomInfo, battle.attackerID)],
        defender: roomActorName(roomInfo, defenderID), winner,
        damageByAttacker: attackerDamage(completed),
        outcome: completed.winner, fromTerritory: Number(battle.fromTerrID),
        targetTerritory: Number(battle.toTerrID), targetOwnerBefore: Number(battle.targetOwnerBefore),
        // Записываем номер нового владельца цели или null, если запись о территории отсутствует.
        targetOwnerAfter: finalTerritory ? Number(finalTerritory.owner) : null,
        rounds: completed.rounds?.length ?? 0, retreatingSide: completed.retreatingSide ?? null,
        status: completed.status, saved
    });
}

// При сборе отряда возвращает номера позиций генералов на указанной территории в списке игрока.
function generalIndexesAt(player, territoryId) {
    // Для каждого генерала сохраняем его исходное место в списке, чтобы после отбора знать номера нужных фигур.
    return player.generals
        // Запоминаем исходные номера генералов. Ноль обозначает первого генерала, поэтому для отсутствующих на
        // участке используем −1.
        .map((general, index) => Number(general.pos) === numericId(territoryId) ? index : -1)
        .filter(index => index >= 0);
}

// При создании боя возвращает состав одной стороны с бандитами, генералами и данными босса.
function makeSide(player, playerId, territoryId, bandits, boss, generalIndexes) {
    // У каждой стороны должна остаться связь с владельцем и местом, куда могут вернуться выжившие.
    return {
        playerID: playerId,
        territoryID: numericId(territoryId),
        // Без босса запас его жизней не влияет на бой. Для генералов берём отдельный список, иначе потери в раунде
        // сразу изменили бы исходный состав.
        bandits: Number(bandits) || 0,
        boss: Boolean(boss),
        bossLife: player ? Number(player.life ?? 3) : 0,
        bossWounded: false,
        generals: [...generalIndexes]
    };
}

// Перед объединением союзников возвращает отдельную запись о вкладе одного игрока.
function sideParticipant(side) {
    // Даже в общем отряде сохраняем владельца и состав каждой группы. При отступлении нужно вернуть именно её
    // уцелевшие фигуры.
    return {
        playerID: Number(side.playerID),
        territoryID: Number(side.territoryID),
        bandits: Number(side.bandits) || 0,
        boss: Boolean(side.boss),
        bossLife: Number(side.bossLife) || 0,
        bossWounded: Boolean(side.bossWounded),
        generals: [...(side.generals ?? [])],
        retreated: false
    };
}

// После изменения состава союзников пересчитывает общую армию без отступивших и возвращает обновлённую сторону.
function syncCombinedAttacker(side) {
    // Ушедшие из боя остаются в истории, но их люди больше не усиливают атаку.
    const participants = side.participants ?? [];
    const active = participants.filter(participant => !participant.retreated);
    side.bandits = active.reduce((sum, participant) => sum + (Number(participant.bandits) || 0), 0);
    // У двух игроков может быть «первый генерал». Связываем номер генерала с хозяином, чтобы при попадании убрать
    // нужную фигуру.
    side.generals = active.flatMap(participant => participant.generals.map(index => ({
        playerID: Number(participant.playerID), index: Number(index)
    })));
    side.bossCount = active.filter(participant => participant.boss && !participant.bossWounded).length;
    // Пересчитываем участие боссов и состав стороны. От этих данных зависят следующие броски и выбор цели для
    // попаданий.
    side.boss = side.bossCount > 0;
    side.bossLife = participants.find(participant => participant.boss || participant.bossWounded)?.bossLife ?? 0;
    side.bossWounded = active.some(participant => participant.bossWounded);
    side.playerIDs = active.map(participant => Number(participant.playerID));
    return side;
}

// При выборе направления возвращает номера соседних территорий по карте.
function neighbors(map, territoryId) {
    // Без данных карты нельзя определить, какие участки граничат с местом боя.
    return map?.territories?.find(territory => numericId(territory.id) === numericId(territoryId))?.neighbors ?? [];
}

// Для отступления возвращает только соседние территории нужного владельца.
function ownedNeighbors(roomInfo, map, playerId, territoryId) {
    // Защита может вывести людей только к себе на соседнюю территорию.
    return neighbors(map, territoryId).filter(id => {
        const territory = getTerritory(roomInfo, id);
        return territory && numericId(territory.owner) === numericId(playerId);
    });
}

// При отказе в боевом действии отправляет игроку код и понятное описание причины. Значение не возвращает.
function sendError(playerId, code, text) {
    // Ошибку видит только автор недопустимой команды. Для остальных участников бой продолжается.
    if (playerId) sendToPlayer(playerId, { command: "battleError", code, text });
}

// После расчёта боя заменяет в памяти комнаты списки территорий и игроков. Значение не возвращает.
function saveRoomState(roomInfo, territoriesState, playersState) {
    // До рассылки результата сохраняем изменения карты и состава игроков. От результата сохранения зависит, можно
    // ли засчитать бой для заданий.
    roomInfo.territoriesState = territoriesState;
    syncPrisonSlots(playersState);
    roomInfo.playersState = playersState;
}

// После изменения карты обновляет комнату в памяти, рассылает событие боя и возвращает true.
async function persistAndBroadcast(roomInfo, battle, event, territoriesState, playersState) {
    saveRoomState(roomInfo, territoriesState, playersState);
    await broadcastBattle(roomInfo, battle, event);
    return true;
}

// Перед атакой возвращает число защитников-бандитов. Для ничейной территории всегда возвращает ноль.
function getTargetBandits(territory) {
    // Unowned territories are empty; ignore stale bandit counts in old room records.
    // На свободной земле старые числа в записи не должны создавать отряд защитников.
    if (numericId(territory.owner) === 0) return 0;
    // Если гарнизон ещё не указан, дополнительных защитников у цели нет.
    return Number(territory.bandits) || 0;
}

// Для полицейского объекта возвращает размер гарнизона. У департамента он вдвое больше.
function configuredPoliceGarrison(roomInfo, owner) {
    // Сила полиции зависит от настроек комнаты. При отсутствии настройки берём 15, у департамента гарнизон вдвое
    // больше.
    const configured = Number(roomInfo.gameSettings?.policeBandits);
    // stationBandits — размер гарнизона полицейского участка.
    const stationBandits = Number.isFinite(configured) ? Math.max(0, configured) : 15;
    // У участка обычный гарнизон, а у департамента с владельцем −2 он вдвое больше.
    return stationBandits * (Number(owner) === -2 ? 2 : 1);
}

// После захвата департамента применяет выбранное правило появления участка и учитывает арестованных на его
// месте. Значение не возвращает.
function resolveCapturedDepartment(roomInfo, territoriesState, playersState, departmentTerritoryID, triggerPlayerID) {
    // При отключённом правиле захват департамента не меняет другие территории.
    const rule = roomInfo.gameSettings?.policeDepartmentCaptureRule ?? "none";
    if (rule === "none") return;
    const department = territoriesState.find(territory => numericId(territory.id) === numericId(departmentTerritoryID));
    if (!department) return;
    // При замене на месте новый участок полиции появится на самой захваченной земле.
    const districtTerritories = territoriesState.filter(territory => numericId(territory.region) === numericId(department.region));
    let station = department;
    // Для случайного размещения берём всю карту или только район департамента. Среди участков без полиции, кроме
    // самой цели, у каждого равный шанс.
    if (["random_territory", "same_district_other_territory"].includes(rule)) {
        const candidates = (rule === "random_territory" ? territoriesState : districtTerritories).filter(territory =>
            numericId(territory.id) !== numericId(department.id)
            && numericId(territory.owner) !== -1 && numericId(territory.owner) !== -2);
        if (!candidates.length) return;
        station = candidates[Math.floor(Math.random() * candidates.length)];
    }
    // Для трёх поддерживаемых вариантов определяем новую территорию полиции и обрабатываем арест находящихся там
    // фигур.
    if (["random_territory", "same_district_other_territory", "replace_on_territory"].includes(rule)) {
        // Аресты одной облавы получают общий номер. По нему игра сможет связать заключённых с одной причиной
        // задержания.
        const capturedTerritoryID = numericId(station.id);
        // raidID — номер рейда для связи всех арестов.
        const raidID = `department:${Date.now()}:${numericId(triggerPlayerID)}`;
        // completedPlayerTurns — общее число уже завершённых личных ходов.
        const completedPlayerTurns = Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0);
        for (const player of playersState) {
            const playerID = numericId(player.id);
            // Бандитов берём у владельца, а генералов и боссов ищем по их положению на карте. Записи в тюрьме нужны,
            // чтобы впоследствии вернуть нужные фигуры их игрокам.
            const ownsTerritory = numericId(station.owner) === playerID;
            const bandits = ownsTerritory ? Math.max(0, Number(station.bandits) || 0) : 0;
            const generals = (player.generals ?? []).filter(general => numericId(general.pos) === capturedTerritoryID);
            const bossInTerritory = numericId(player.boss?.pos) === capturedTerritoryID;
            if (!bandits && !generals.length && !bossInTerritory) continue;
            player.prisoners ??= [];
            player.prisoners.push({ raidID, capturedTerritoryID, bandits,
                generalIds: generals.map(general => {
                    // Если у генерала ещё нет номера, собираем его из номера игрока, времени и места генерала в списке.
                    general.id ??= `${playerID}:general:${Date.now()}:${(player.generals ?? []).indexOf(general)}`;
                    return general.id;
                }), boss: bossInTerritory, policeTriggerPlayerID: numericId(triggerPlayerID),
                releaseAfterPlayerTurn: numericId(triggerPlayerID),
                releaseOnTurnNumber: Number(roomInfo.gameState.turnNumber ?? 1) + 1,
                prisonPlayerTurnSerial: completedPlayerTurns });
            // У арестованных командиров временно нет позиции на карте. Пока они в заключении, ходить ими нельзя.
            if (ownsTerritory) { station.owner = 0; station.bandits = 0; station.activeBandits = 0; }
            // Каждому арестованному генералу убираем позицию и возможность действовать, ставим отметку тюрьмы. Возвращать
            // значение не нужно.
            generals.forEach(general => { general.pos = null; general.active = false; general.inPrison = true; });
            // Если босс застигнут полицией, убираем его позицию, отключаем действия и отмечаем арест.
            if (bossInTerritory && player.boss) player.boss = { ...player.boss, pos: null, active: false, inPrison: true };
        }
    // Если правило не выбрало место для нового участка, на карте ничего не меняется.
    } else return;
    // Бывший участок игрока теперь защищает полиция. Код владельца −1 отличает её от нейтральной земли.
    station.owner = -1;
    station.bandits = Math.max(0, Number(roomInfo.gameSettings?.policeBandits) || 15);
    station.activeBandits = station.bandits;
}

// Для выбора правил боя возвращает true, если территорией владеет участок или департамент.
function isPoliceTerritory(territory) {
    // Оба отрицательных кода означают полицию. Ноль обозначает свободную землю, её захват проходит по другим
    // правилам.
    return numericId(territory?.owner) === -1 || numericId(territory?.owner) === -2;
}

// При сборе защиты возвращает признак полицейского генерала по владельцу территории.
function hasPoliceGeneral(territory) {
    // И участок, и департамент могут выставить полицейского генерала.
    return isPoliceTerritory(territory);
}

// После проверки атаки составляет начальную запись боя с исходными отрядами. Возвращает её или null.
function makeBattle(roomInfo, playerId, request, source, target, map) {
    // Защитника ищем по прежнему владельцу цели. У полиции и свободной земли карточки игрока нет.
    const attackerPlayer = getPlayer(roomInfo, playerId);
    const defenderPlayer = numericId(target.owner) > 0 ? getPlayer(roomInfo, target.owner) : null;
    // attackerGenerals — генералы соответствующего отряда.
    const attackerGenerals = generalIndexesAt(attackerPlayer, source.id);
    // Полный уход разрешает забрать с собой всех командиров и оставить исходную территорию.
    const abandonTerritory = request.abandonTerritory === true;
    // Если игрок выбрал генерала, берём указанного из присутствующих или первого доступного. Когда на месте
    // никого нет, такую армию собрать нельзя.
    const selectedGeneralIndex = request.general
        ? (Number.isInteger(Number(request.generalIndex)) && attackerGenerals.includes(Number(request.generalIndex))
            ? Number(request.generalIndex) : attackerGenerals[0])
        : null;
    if (request.general && selectedGeneralIndex === undefined) return null;
    // При полном уходе отправляем всех генералов, в обычную атаку можно взять максимум одного.
    const selectedGeneralIndexes = abandonTerritory ? attackerGenerals
        : selectedGeneralIndex === undefined || selectedGeneralIndex === null ? [] : [selectedGeneralIndex];

    // Для полицейского генерала достаточно условного номера 0. В списке генералов игрока его нет.
    const defenderGenerals = defenderPlayer ? generalIndexesAt(defenderPlayer, target.id)
        : hasPoliceGeneral(target) ? [0] : [];
    // Босс участвует только там, где стоит его фигура. При полном уходе он идёт с отрядом автоматически.
    const attackerBossAtSource = numericId(attackerPlayer.boss?.pos) === numericId(source.id);
    const attackerBoss = abandonTerritory ? attackerBossAtSource : Boolean(request.boss) && attackerBossAtSource;
    const defenderBoss = Boolean(defenderPlayer) && numericId(defenderPlayer.boss?.pos) === numericId(target.id);
    // Даже без бандитов защищаться могут командиры. Только совершенно пустую цель можно занять без броска.
    const defenderBandits = getTargetBandits(target);
    const defenderHasUnits = defenderBandits > 0 || defenderBoss || defenderGenerals.length > 0;
    // Разделяем нападающих и защитников, чтобы попадания одной стороны уменьшали силы другой.
    const attackerSide = makeSide(attackerPlayer, playerId, source.id, request.bandits, attackerBoss,
        // Передаём позиции выбранных генералов внутри списка атакующего игрока.
        selectedGeneralIndexes);
    // defenderSide — защищающаяся сторона и её состав.
    const defenderSide = makeSide(defenderPlayer, target.owner, target.id, defenderBandits, defenderBoss, defenderGenerals);

    // У каждого боя свой номер. Он отличает ответы на старое окно боя от команд по новому нападению.
    const defenderID = defenderPlayer ? numericId(defenderPlayer.id) : numericId(target.owner);
    return {
        id: randomUUID(),
        roomID: numericId(roomInfo.id),
        attackerID: numericId(playerId),
        // Место выхода, цель и прежний гарнизон нужны, чтобы в конце боя рассчитать смену владельца и вернуть
        // выживших.
        defenderID,
        fromTerrID: numericId(source.id),
        toTerrID: numericId(target.id),
        sourceBanditsBefore: Number(source.bandits) || 0,
        targetOwnerBefore: numericId(target.owner),
        targetBanditsBefore: Number(target.bandits) || 0,
        // В первых двух записях будут накапливаться потери. Отдельные копии позволят восстановить момент до первого
        // броска.
        mapName: roomInfo.map,
        attacker: attackerSide,
        defender: defenderSide,
        initialAttacker: structuredClone(attackerSide),
        // Сохраняем точный состав отправленного отряда. С исходной территории нужно снять только этих людей.
        initialDefender: structuredClone(defenderSide),
        selectedBandits: Number(request.bandits) || 0,
        selectedBoss: attackerBoss,
        selectedGeneralIndex: selectedGeneralIndexes[0] ?? null,
        selectedGeneralIndexes,
        abandonTerritory,
        // От наличия защиты зависит, нужны ли броски. Право отступить требует своего соседнего участка и доступно
        // только игроку.
        defenderHasUnits,
        policeDefender: !defenderPlayer && isPoliceTerritory(target),
        defenderCanRetreat: defenderPlayer
            ? ownedNeighbors(roomInfo, map, defenderPlayer.id, target.id).length > 0 : false,
        // В начале боя никто ещё не подтвердил бросок, а значит и потерь за раунды нет.
        status: "await_rolls",
        rounds: [],
        rollReadyPlayers: [],
        createdAt: Date.now()
    };
}

// Когда союзники договорились, объединяет их отряды и назначает первого бросающего. Возвращает бой или null.
function makeDoubleAttackBattle(roomInfo, organizerID, organizerRequest, organizerSource, helperID, helperSource,
    // Для группы помощника отдельно задаём вклад и общую цель, чтобы его фигуры не смешались с армией
    // организатора.
    helperOffer, target, map) {
    // Перед объединением армий проверяем, что каждый участник может отправить заявленные силы и оставить охрану
    // дома.
    const base = makeBattle(roomInfo, organizerID, organizerRequest, organizerSource, target, map);
    const helperPlayer = getPlayer(roomInfo, helperID);
    const helperGeneralsAtSource = generalIndexesAt(helperPlayer, helperSource.id);
    const helperGeneralIndex = helperOffer.general
        ? (Number.isInteger(Number(helperOffer.generalIndex)) && helperGeneralsAtSource.includes(Number(helperOffer.generalIndex))
            ? Number(helperOffer.generalIndex) : helperGeneralsAtSource[0])
        : null;
    const helperBoss = Boolean(helperOffer.boss) && numericId(helperPlayer.boss?.pos) === numericId(helperSource.id);
    const helperBandits = Number(helperOffer.bandits) || 0;
    const helperSelectedUnits = helperBandits + Number(helperBoss) + Number(helperGeneralIndex !== null && helperGeneralIndex !== undefined);
    const helperSourceUnits = (Number(helperSource.bandits) || 0) + Number(numericId(helperPlayer.boss?.pos) === numericId(helperSource.id))
        + helperGeneralsAtSource.length;
    // Проверяем, есть ли исходный бой и союзник, хватает ли у него бандитов и отправил ли он хотя бы одну фигуру.
    if (!base || !helperPlayer || helperBandits > Number(helperSource.bandits) || helperSelectedUnits < 1
        // Нельзя отправлять весь отряд без остатка или включать в него босса, которого здесь нет.
        || helperSelectedUnits >= helperSourceUnits || (helperOffer.boss && !helperBoss)
        || (helperOffer.general && helperGeneralIndex === undefined)) return null;
    if (numericId(helperSource.owner) !== helperID
        || !neighbors(map, target.id).some(id => numericId(id) === numericId(helperSource.id))) return null;

    // У организатора первый бросок. Сохраняем обе группы отдельно, чтобы дальше учитывать, чья очередь бросать и
    // кто именно понёс потери.
    const helperSide = makeSide(helperPlayer, helperID, helperSource.id, helperBandits, helperBoss,
        helperGeneralIndex === undefined || helperGeneralIndex === null ? [] : [helperGeneralIndex]);
    base.isDoubleAttack = true;
    base.coAttackerIDs = [Number(organizerID), Number(helperID)];
    // Запоминаем по отдельности составы организатора и союзника, чтобы распределять потери и не путать владельцев
    // фигур.
    base.attacker.participants = [sideParticipant(base.attacker), sideParticipant(helperSide)];
    syncCombinedAttacker(base.attacker);
    base.initialAttacker = structuredClone(base.attacker);
    base.attackerParticipants = base.attacker.participants;
    base.initialAttackerParticipants = structuredClone(base.attacker.participants);
    base.retreatedParticipants = [];
    base.nextAttackerRollerID = Number(organizerID);
    base.helperFromTerrID = Number(helperSource.id);
    base.helperSelectedBandits = helperBandits;
    base.helperSelectedBoss = helperBoss;
    base.helperSelectedGeneralIndex = helperGeneralIndex;
    base.selectedBandits = Number(organizerRequest.bandits) + helperBandits;
    base.selectedBoss = Boolean(organizerRequest.boss || helperBoss);
    base.selectedGeneralIndex = organizerRequest.general ? base.selectedGeneralIndex : helperGeneralIndex;
    return base;
}

// Перед раундом возвращает номера игроков, от которых нужны броски. Полиция ходит автоматически.
function requiredRollPlayers(battle) {
    // За всю атаку бросает один назначенный игрок. Для начала раунда ждём его и защитника.
    const attackerRoller = battle.isDoubleAttack ? Number(battle.nextAttackerRollerID) : Number(battle.attackerID);
    if (battle.policeDefender) return [attackerRoller];
    return [attackerRoller, battle.defenderID].filter(Boolean).map(Number);
}

// После подтверждения броска возвращает true, если готовы все нужные участники.
function allPlayersReady(battle) {
    // Достаточно готовности тех, кто бросает в этом раунде. Второго союзника и зрителей не ждём.
    return requiredRollPlayers(battle).every(playerId => (battle.rollReadyPlayers ?? []).includes(playerId));
}

// Когда броски собраны, рассчитывает очередной раунд и сообщает о нём или завершает бой. После завершения не
// передаёт вызывающему коду отдельного результата.
async function rollNextRound(roomInfo, battle) {
    // После расчёта важно различать паузу для отступления, окончательную победу и ожидание нового броска. От
    // этого зависит следующее доступное действие.
    const rolled = rollBattleRound(battle);
    if (rolled.pendingRetreatRequest && !rolled.winner) {
        rolled.status = "await_retreat_confirmation";
        rolled.retreatingSide = rolled.pendingRetreatRequest.side;
        await saveActiveBattle(roomInfo, rolled);
        await broadcastBattle(roomInfo, rolled, "retreatConfirmation");
        return;
    }
    if (rolled.winner) {
        rolled.status = "resolving";
        await finishBattle(roomInfo, rolled, { winner: rolled.winner });
        return;
    }
    await saveActiveBattle(roomInfo, rolled);
    await broadcastBattle(roomInfo, rolled, "roundComplete");
}

// При нажатии на бросок проверяет участника, отмечает готовность и запускает раунд, если все готовы. Ответ о
// бое отправляет участникам. Отдельных данных вызывающему коду не передаёт.
async function submitRoll(roomInfo, battle, playerId) {
    // Учитываем готовность только от тех, кому в этом раунде действительно положено бросать.
    if (!requiredRollPlayers(battle).includes(playerId)) {
        return sendError(playerId, "battleWrongPlayer", "Вы не участвуете в этом бою.");
    }
    if (battle.status !== "await_rolls") {
        return sendError(playerId, "battleNotReady", "Сейчас нельзя бросить кубики.");
    }
    // Пока второй игрок решает, показываем первой стороне ожидание. Когда готовы оба, считаем потери один раз.
    battle.rollReadyPlayers ??= [];
    if (battle.rollReadyPlayers.includes(playerId)) return;

    battle.rollReadyPlayers.push(playerId);
    if (allPlayersReady(battle)) {
        if (roundsInProgress.has(battle.id)) return;
        roundsInProgress.add(battle.id);
        battle.status = "rolling";
        try {
            await saveActiveBattle(roomInfo, battle);
            await rollNextRound(roomInfo, battle);
        } finally {
            roundsInProgress.delete(battle.id);
        }
    } else {
        await saveActiveBattle(roomInfo, battle);
        if (battle.status === "await_rolls") await broadcastBattle(roomInfo, battle, "rollReady");
    }
}

// По запросу одиночной атаки проверяет ход, соседство и войска. Начинает бой или сразу завершает захват
// пустой цели. Ответ о бое отправляет участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_requestAttack(socket, request) {
    // Комнату выбираем из запроса, личность нападающего устанавливаем по его подключению.
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    // Без комнаты и действующего игрока нельзя определить доступную армию.
    if (!playerId || !roomInfo) return sendError(playerId, "battleRoomMissing", "Комната или игрок не найдены.");
    // Сначала завершаем прежний бой или переговоры. Два нападения могли бы использовать один гарнизон
    // одновременно.
    if (activeBattles.has(numericId(roomInfo.id))) return sendError(playerId, "battleAlreadyActive", "В этой комнате уже идёт бой.");
    if (roomInfo.activeTurn?.pendingDoubleAttack) return sendError(playerId, "doubleAttackPending", "Сначала завершите переговоры о двойной атаке.");

    // В текущей очереди проверяем личный номер ходящего и название шага, на котором он находится.
    const activePlayer = roomInfo.gameSettings.playerOrder?.[roomInfo.gameState.activePlayer - 1];
    const activePhase = roomInfo.gameSettings.phaseOrder?.[roomInfo.gameState.activePhase];
    // Наблюдатели видят карту, но распоряжаться отрядами не могут.
    if (!(roomInfo.gameSettings.playingPlayerIDs ?? roomInfo.gameSettings.playerOrder).map(Number).includes(playerId)) {
        return sendError(playerId, "battlePlayerDisabled", "Вы отключены от игры администратором.");
    }
    // Только владелец хода может начать бой и только в фазе атаки.
    if (numericId(activePlayer) !== playerId || activePhase !== "attack") {
        return sendError(playerId, "battleWrongTurn", "Сейчас нельзя начать атаку.");
    }

    // Нужны оба участка, хозяин отряда и схема соседства. Число отправляемых людей проверяем до списания.
    const source = getTerritory(roomInfo, request.fromTerrID);
    const target = getTerritory(roomInfo, request.toTerrID);
    const map = mapForRoom(roomInfo);
    const player = getPlayer(roomInfo, playerId);
    const bandits = Number(request.bandits);
    if (!source || !target || !player || !map || !Number.isInteger(bandits) || bandits < 0) {
        return sendError(playerId, "battleBadRequest", "Не удалось определить отряд или территории.");
    }
    // Атакующий должен владеть местом выхода. Между своими участками действует обычное перемещение.
    if (numericId(source.owner) !== playerId || numericId(target.owner) === playerId) {
        return sendError(playerId, "battleBadTerritory", "Выберите свою территорию и соседнюю цель.");
    }
    // Доступность атаки определяется общей границей на выбранной карте.
    if (!neighbors(map, source.id).some(id => numericId(id) === numericId(target.id))) {
        return sendError(playerId, "battleNotNeighbors", "Целевая территория должна быть соседней.");
    }

    // Отдельно считаем командиров и бандитов на участке. Это позволяет отличить отправку части войск от полного
    // ухода.
    const generalsAtSource = generalIndexesAt(player, source.id);
    const bossAtSource = numericId(player.boss?.pos) === numericId(source.id);
    // abandonTerritory — решение полностью оставить территорию.
    const abandonTerritory = request.abandonTerritory === true;
    // selectedGeneralIndex — командиры, выбранные для действия.
    const selectedGeneralIndex = request.general
        ? (Number.isInteger(Number(request.generalIndex)) && generalsAtSource.includes(Number(request.generalIndex))
            ? Number(request.generalIndex) : generalsAtSource[0])
        : null;
    // selectedBoss — командиры, выбранные для действия.
    const selectedBoss = abandonTerritory ? bossAtSource : Boolean(request.boss) && bossAtSource;
    // selectedGeneralIndexes — командиры, выбранные для действия.
    const selectedGeneralIndexes = abandonTerritory ? generalsAtSource
        // Сравниваем число выбранных фигур со всем гарнизоном, включая командиров.
        : selectedGeneralIndex === undefined || selectedGeneralIndex === null ? [] : [selectedGeneralIndex];
    const selectedGeneralCount = selectedGeneralIndexes.length;
    // selectedUnits — сколько фигур игрок выбрал для действия.
    const selectedUnits = bandits + Number(selectedBoss) + selectedGeneralCount;
    const sourceUnits = (Number(source.bandits) || 0) + Number(bossAtSource) + generalsAtSource.length;
    const invalidForce = abandonTerritory
        // При полном уходе нельзя оставить часть гарнизона или отправить пустой отряд.
        ? !Number.isInteger(bandits) || bandits !== (Number(source.bandits) || 0) || selectedUnits < 1 || selectedUnits !== sourceUnits
        // В обычной атаке хотя бы один бандит остаётся дома.
        : (Number(source.bandits) || 0) < 1 || bandits > (Number(source.bandits) || 0) - 1 || selectedUnits < 1 || selectedUnits >= sourceUnits;
    // Отказываем до создания боя, чтобы ошибочный состав не повлиял на полицию.
    if (invalidForce) {
        return sendError(playerId, "battleMustLeaveBandit", abandonTerritory
            ? "Для атаки всем отрядом выберите все фигуры на исходной территории."
            : "Для атаки оставьте хотя бы одного бандита на исходной территории.");
    }
    // Для занятия свободной земли нужно не меньше трёх бандитов. Командиры эту тройку не заменяют.
    if (numericId(target.owner) === 0 && bandits < 3) {
        return sendError(playerId, "battleEmptyNeedsThreeBandits", "Для захвата пустой территории отправьте не менее трёх бандитов.");
    }
    // Перед отправкой командиров убеждаемся, что фигуры действительно стоят в месте выхода.
    if (!abandonTerritory && Boolean(request.boss) && !bossAtSource) return sendError(playerId, "battleBossMissing", "Босса нет на исходной территории.");
    if (!abandonTerritory && Boolean(request.general) && selectedGeneralIndex === undefined) return sendError(playerId, "battleGeneralMissing", "Генерала нет на исходной территории.");

    // Запоминаем состояние до первого броска. Если собрать отряд не удалось, нападение не засчитываем.
    const battle = makeBattle(roomInfo, playerId, { ...request, bandits }, source, target, map);
    if (!battle) return sendError(playerId, "battleGeneralMissing", "Не удалось выбрать генерала для атаки.");

    // Одно нападение учитываем один раз независимо от количества раундов.
    roomInfo.activeTurn ??= {};
    incrementPoliceEscalationAttackCount(roomInfo.activeTurn, target.id);
    roomInfo.activeTurn.attackOccurred = true;
    // Штурм полиции отмечаем отдельно, он влияет на последующий бросок напряжения.
    if (numericId(target.owner) === -1 || numericId(target.owner) === -2) {
        roomInfo.activeTurn.policeAttackOccurred = true;
    }
    await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);

    // Пустую цель передаём без бросков. Оба отряда сохраняют исходный состав.
    if (!battle.defenderHasUnits) {
        battle.status = "fighting";
        battle.winner = "attacker";
        battle.attacker = battle.initialAttacker;
        battle.defender = battle.initialDefender;
        // Проводим захват через общее завершение боя, чтобы обновить владения и задания по тем же правилам.
        await saveActiveBattle(roomInfo, battle);
        logBattleStarted(roomInfo, battle);
        return finishBattle(roomInfo, battle, { winner: "attacker", captureEmpty: true });
    }

    // При наличии защитников сохраняем бой до рассылки. Тогда первый ответ уже найдёт его в комнате.
    await saveActiveBattle(roomInfo, battle);
    logBattleStarted(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "battleStarted");
}

// При переговорах возвращает true, если указанный союзник может послать выбранный отряд к цели.
function validContribution(roomInfo, playerID, territoryID, selection, target, map) {
    // У каждого союзника проверяем собственную точку выхода и возможность дойти оттуда до общей цели.
    if (!selection || typeof selection !== "object" || !target || !map) return false;
    const player = getPlayer(roomInfo, playerID);
    const source = getTerritory(roomInfo, territoryID);
    if (!player || !source || numericId(source.owner) !== Number(playerID)
        || !neighbors(map, target.id).some(id => numericId(id) === numericId(source.id))) return false;
    const bandits = Number(selection.bandits);
    // Каждый участник оставляет хотя бы одного бандита дома.
    if (!Number.isInteger(bandits) || bandits < 0 || (Number(source.bandits) || 0) < 1 || bandits > (Number(source.bandits) || 0) - 1) return false;
    // Командиры должны находиться в заявленном отряде, а выбранные силы не могут быть пустыми или составлять весь
    // гарнизон.
    const generals = generalIndexesAt(player, source.id);
    // generalIndex — номер генерала, чтобы отличить его от остальных.
    const generalIndex = selection.general
        ? (Number.isInteger(Number(selection.generalIndex)) && generals.includes(Number(selection.generalIndex)) ? Number(selection.generalIndex) : generals[0])
        : null;
    const boss = Boolean(selection.boss) && numericId(player.boss?.pos) === numericId(source.id);
    if (selection.boss && !boss || selection.general && generalIndex === undefined) return false;
    // selected — выбранные элементы для дальнейшего действия.
    const selected = bandits + Number(boss) + Number(generalIndex !== null && generalIndex !== undefined);
    const total = (Number(source.bandits) || 0) + generals.length + Number(numericId(player.boss?.pos) === numericId(source.id));
    if (selected < 1 || selected >= total) return false;
    return true;
}

// При изменении переговоров отправляет одному участнику сообщение о совместной атаке. Значение не возвращает.
function sendDouble(playerID, data) {
    sendToPlayer(Number(playerID), { command: "doubleAttack", ...data });
}

// После согласия повторно проверяет оба отряда и начинает совместный бой или сообщает об отказе. Ответ о бое
// отправляет участникам. Отдельных данных вызывающему коду не передаёт.
async function startDoubleAttack(roomInfo, pending) {
    // Пока шли переговоры, состав армий мог измениться. Сверяем оба предложения с текущей картой.
    const map = mapForRoom(roomInfo);
    const target = getTerritory(roomInfo, pending.targetID);
    const source = getTerritory(roomInfo, pending.organizerRequest.fromTerrID);
    const helperSource = getTerritory(roomInfo, pending.helperTerrID);
    if (!target || !source || !helperSource || !validContribution(roomInfo, pending.organizerID, source.id, pending.organizerRequest, target, map)
        || !validContribution(roomInfo, pending.helperID, helperSource.id, pending.offer, target, map)) {
        // Закрываем устаревшие переговоры, иначе участники не смогут начать новое нападение.
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.organizerID, { event: "error", text: "Состав отряда или территория изменились; двойная атака отменена." });
        return;
    }
    // Если условия общей атаки больше не выполняются, возвращаем игроков к выбору без списания людей.
    if (numericId(target.owner) === 0 && Number(pending.organizerRequest.bandits) + Number(pending.offer.bandits) < 3) {
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.organizerID, { event: "error", text: "Для захвата пустой территории нужно отправить вместе не менее трёх бандитов." });
        return;
    }
    // Объединяем только проверенные отряды. Отказ при сборке не должен запустить раунд.
    const battle = makeDoubleAttackBattle(roomInfo, pending.organizerID, pending.organizerRequest, source,
        // Добавляем данные союзника, его владение и отряд, общую цель и карту для проверки пути.
        pending.helperID, helperSource, pending.offer, target, map);
    if (!battle) return sendDouble(pending.organizerID, { event: "error", text: "Не удалось сформировать общую атакующую армию." });
    incrementPoliceEscalationAttackCount(roomInfo.activeTurn, target.id);
    // У двух союзников одно нападение на общую цель. Штурм полиции учитываем отдельно.
    roomInfo.activeTurn.attackOccurred = true;
    if (numericId(target.owner) === -1 || numericId(target.owner) === -2) {
        roomInfo.activeTurn.policeAttackOccurred = true;
    }
    // После начала боя ответы на старое предложение больше не действуют.
    roomInfo.activeTurn.pendingDoubleAttack = null;
    await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    // Если цель свободна от защитников, оба союзника сохраняют свои силы и сразу получают итог.
    if (!battle.defenderHasUnits) {
        battle.status = "fighting"; battle.winner = "attacker";
        await saveActiveBattle(roomInfo, battle);
        logBattleStarted(roomInfo, battle);
        return finishBattle(roomInfo, battle, { winner: "attacker", captureEmpty: true });
    }
    // В остальных случаях ждём броска от назначенного участника.
    await saveActiveBattle(roomInfo, battle);
    logBattleStarted(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "battleStarted");
}

// По предложению игрока проверяет возможность совместного нападения и отправляет условия союзнику. Ответ о
// бое отправляет участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_requestDoubleAttack(socket, request) {
    // Переговоры принадлежат конкретной комнате и не должны пересекаться с другим активным боем.
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    if (!roomInfo || !playerID) return sendError(playerID, "battleRoomMissing", "Комната или игрок не найдены.");
    if (activeBattles.has(numericId(roomInfo.id)) || roomInfo.activeTurn?.pendingDoubleAttack) return sendError(playerID, "doubleAttackBusy", "В комнате уже идёт бой или переговоры.");
    const activePlayer = roomInfo.gameSettings.playerOrder?.[roomInfo.gameState.activePlayer - 1];
    // Начать совместный бой может только игрок, чей сейчас ход, и только в фазе атаки.
    if (numericId(activePlayer) !== playerID || roomInfo.gameSettings.phaseOrder?.[roomInfo.gameState.activePhase] !== "attack") return sendError(playerID, "battleWrongTurn", "Сейчас нельзя начать атаку.");
    // Сверяем очередь и право пригласить владельца выбранного соседнего участка.
    if (!(roomInfo.gameSettings.playingPlayerIDs ?? roomInfo.gameSettings.playerOrder).map(Number).includes(playerID)) return sendError(playerID, "battlePlayerDisabled", "Вы отключены от игры администратором.");
    const target = getTerritory(roomInfo, request.toTerrID), organizerSource = getTerritory(roomInfo, request.fromTerrID), helperSource = getTerritory(roomInfo, request.helperTerrID);
    const map = mapForRoom(roomInfo), helperID = Number(helperSource?.owner);
    // Для общей атаки нужны карта, цель и два отряда. Союзник должен быть другим игроком и не может владеть целью.
    if (!target || !organizerSource || !helperSource || !map || !request.organizer || !request.offer || !helperID || helperID <= 0 || helperID === playerID || helperID === numericId(target.owner)) return sendError(playerID, "doubleAttackInvalidHelper", "Выберите соседнюю территорию другого игрока.");
    // Условия предложения должны описывать допустимую атаку, даже пока помощник ещё не ответил.
    if (numericId(target.owner) === playerID || !validContribution(roomInfo, playerID, organizerSource.id, request.organizer, target, map)
        || !validContribution(roomInfo, helperID, helperSource.id, request.offer, target, map)) return sendError(playerID, "doubleAttackInvalidForce", "Выбранный состав не может выступить в атаке.");
    // На свободную территорию союзники должны послать суммарно хотя бы трёх бандитов. Иначе сообщаем об отказе.
    if (numericId(target.owner) === 0 && Number(request.organizer.bandits) + Number(request.offer.bandits) < 3) return sendError(playerID, "battleEmptyNeedsThreeBandits", "Для захвата пустой территории нужно отправить вместе не менее трёх бандитов.");
    const pending = { id: randomUUID(), organizerID: playerID, helperID, invitedHelperID: helperID, helperTerrID: numericId(helperSource.id), targetID: numericId(target.id), organizerRequest: request.organizer, offer: request.offer, offerFromID: playerID, recipientID: helperID };
    // Сохраняем адресата и условия, чтобы встречное предложение попало нужному игроку.
    roomInfo.activeTurn ??= {};
    roomInfo.activeTurn.pendingDoubleAttack = pending;
    // Для задания может быть важен уже сам факт предложения, независимо от исхода будущего боя.
    if (roomInfo.questState) {
        const targetIsPlayer = roomInfo.playersState.some(player => Number(player.id) === Number(target.owner));
        await sendQuestEvidence(roomInfo, { phase: "attack", playerID, doubleAttack: "propose", success: false,
            player: targetIsPlayer, policeTarget: Number(target.owner) < 0, freeTarget: Number(target.owner) === 0 });
    }
    // Другим участникам не нужно отвечать на эти переговоры. Оповещаем их непосредственных участников.
    await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    sendDouble(helperID, { event: "offer", roomID: roomInfo.id, negotiationID: pending.id, organizerID: playerID,
        fromTerrID: numericId(organizerSource.id), helperTerrID: pending.helperTerrID, targetID: pending.targetID,
        // Передаём состав инициатора, предложенные условия и номер того, кто сделал последнее предложение.
        organizerRequest: pending.organizerRequest, offer: pending.offer, offerFromID: pending.offerFromID, counter: false });
    sendDouble(playerID, { event: "waiting", negotiationID: pending.id });
}

// По ответу союзника обрабатывает согласие, отказ или изменение состава. При согласии передаёт управление
// запуску атаки. Ответ о бое отправляет участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_respondDoubleAttack(socket, request) {
    // Находим открытые переговоры комнаты по сообщению ответившего игрока.
    const playerID = Number(getPlayerId(socket)), roomInfo = roomsDB.get(numericId(request.roomID));
    const pending = roomInfo?.activeTurn?.pendingDoubleAttack;
    // Ответ принадлежит одному адресату и одному предложению. Старое окно не даёт принять уже изменённые условия.
    if (!pending || pending.id !== request.negotiationID || Number(pending.recipientID) !== playerID) return sendError(playerID, "doubleAttackNotYourOffer", "Это предложение уже закрыто или адресовано другому игроку.");
    // Отказ может сам по себе выполнить условие задания. Учитываем его до удаления предложения.
    if (request.action === "decline") {
        if (roomInfo.questState) {
            const target = getTerritory(roomInfo, pending.targetID);
            const targetIsPlayer = roomInfo.playersState.some(player => Number(player.id) === Number(target?.owner));
            await sendQuestEvidence(roomInfo, { phase: "attack", playerID, doubleAttack: "decline", success: false,
                player: targetIsPlayer, policeTarget: Number(target?.owner) < 0, freeTarget: Number(target?.owner) === 0 });
        }
        // После отказа освобождаем фазу атаки и уведомляем другую сторону.
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.organizerID, { event: "declined", roomID: roomInfo.id, negotiationID: pending.id, organizerRequest: pending.organizerRequest });
        return;
    }
    // Отмена прекращает переговоры без запуска боя и без списания сил.
    if (request.action === "cancel") {
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.invitedHelperID, { event: "cancelled", negotiationID: pending.id });
        return;
    }
    // Встречные условия меняют вклад именно ответившего игрока, поэтому сначала определяем его роль и место
    // выхода.
    if (request.action === "counter") {
        const map = mapForRoom(roomInfo), target = getTerritory(roomInfo, pending.targetID);
        if (playerID !== Number(pending.organizerID) && playerID !== Number(pending.invitedHelperID)) return sendError(playerID, "doubleAttackWrongParty", "Вы не участвуете в этих переговорах.");
        const isOrganizer = playerID === Number(pending.organizerID);
        const territoryID = isOrganizer ? pending.organizerRequest.fromTerrID : pending.helperTerrID;
        const source = getTerritory(roomInfo, territoryID);
        // Чужой состав не меняем. Новый отряд должен подходить для атаки с этой территории.
        if (!validContribution(roomInfo, playerID, source?.id, request.offer, target, map)) return sendError(playerID, "doubleAttackInvalidForce", "Такой состав не может участвовать в атаке.");
        if (isOrganizer) pending.organizerRequest = request.offer;
        else pending.offer = request.offer;
        // Меняем адресата. Теперь подтвердить условия должен второй участник.
        pending.offerFromID = playerID;
        pending.recipientID = isOrganizer ? Number(pending.invitedHelperID) : Number(pending.organizerID);
        sendDouble(pending.recipientID, { event: "offer", roomID: roomInfo.id, negotiationID: pending.id, organizerID: pending.organizerID,
            fromTerrID: numericId(getTerritory(roomInfo, pending.organizerRequest.fromTerrID)?.id), helperTerrID: pending.helperTerrID,
            targetID: pending.targetID, organizerRequest: pending.organizerRequest,
            // Пересылаем изменённое предложение и отмечаем его как встречное, чтобы клиент показал нужные кнопки.
            offer: pending.offer, offerFromID: pending.offerFromID, counter: true });
        return updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    }
    // Своё предложение принять нельзя. После согласия второй стороны ещё раз сверяем армии перед боем.
    if (request.action === "accept") {
        if (pending.offerFromID === playerID) return sendError(playerID, "doubleAttackSelfAccept", "Нельзя принять собственное предложение.");
        // The ally is fixed by the originally invited player; only the proposer may change the force.
        pending.helperID = Number(pending.invitedHelperID);
        return startDoubleAttack(roomInfo, pending);
    }
    // Неизвестный ответ оставляет переговоры открытыми.
    return sendError(playerID, "doubleAttackBadAction", "Неизвестный ответ на предложение.");
}

// По команде броска находит текущий бой и передаёт запрос на проверку готовности. Ответ о бое отправляет
// участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_battleRoll(socket, request) {
    const playerId = Number(getPlayerId(socket));
    // Готовность относится к бою этой комнаты. Запоздалый бросок не должен создавать новый бой.
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    if (!battle) return sendError(playerId, "battleNotActive", "Сейчас бой не активен.");
    return submitRoll(roomInfo, battle, playerId);
}

// После решения защитника проверяет его право сражаться или отступить и обновляет бой. Ответ о бое отправляет
// участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_battleDefenderDecision(socket, request) {
    // Выбор между боем и отступлением принадлежит защитнику, пока броски ещё не состоялись.
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    if (!battle || battle.status !== "await_rolls" || playerId !== battle.defenderID) {
        return sendError(playerId, "battleNotYourDecision", "Сейчас вы не принимаете решение по этому бою.");
    }
    // Согласие сражаться означает готовность к броску. Полиция всегда защищает свою землю.
    if (request.decision === "fight") return submitRoll(roomInfo, battle, playerId);
    if (battle.policeDefender) return sendError(playerId, "battlePoliceCannotRetreat", "Полиция не отступает с участка.");
    if (request.decision !== "retreat") return sendError(playerId, "battleBadDecision", "Неизвестное решение.");

    // Для отхода защиты нужен хотя бы один свой соседний участок.
    const map = mapForRoom(roomInfo);
    const options = ownedNeighbors(roomInfo, map, battle.defenderID, battle.toTerrID);
    if (!options.length) return sendError(playerId, "battleNoRetreat", "Нет своей соседней территории для отступления.");
    // Фиксируем число завершённых раундов. Пока игрок выбирает направление, новые броски не нужны.
    battle.status = "await_retreat_destination";
    battle.retreatingSide = "defender";
    battle.retreatAfterRound = battle.rounds.length;
    battle.retreatOptions = options;
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "chooseRetreatDestination");
}

// По просьбе об отступлении сохраняет, кто и после какого раунда хочет уйти, и запрашивает ответ. Ответ о бое
// отправляет участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_requestBattleRetreat(socket, request) {
    // Отступление доступно игрокам. Полицейский гарнизон участок не покидает.
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    if (battle?.policeDefender && playerId === Number(battle.defenderID)) {
        return sendError(playerId, "battlePoliceCannotRetreat", "Полиция не отступает с участка.");
    }
    // На стадии выбора последствий раунда открывать ещё одно окно отступления уже поздно.
    if (!battle || !["await_rolls", "rolling"].includes(battle.status)) return sendError(playerId, "battleNotActive", "Сейчас нельзя отступить из этого боя.");
    // Сверяем роль игрока в бою. Защите дополнительно нужен собственный соседний участок.
    const participant = battle.isDoubleAttack && battle.attacker.participants?.find(item => Number(item.playerID) === playerId && !item.retreated);
    const side = participant ? "attacker" : playerId === battle.attackerID ? "attacker" : playerId === battle.defenderID ? "defender" : null;
    if (!side) return sendError(playerId, "battleWrongPlayer", "Вы не участвуете в этом бою.");
    if (side === "defender" && !ownedNeighbors(roomInfo, mapForRoom(roomInfo), battle.defenderID, battle.toTerrID).length) {
        return sendError(playerId, "battleNoRetreat", "Нет своей соседней территории для отступления. Придётся продолжить бой.");
    }
    // Когда решение уже ожидается, вторая просьба могла бы подменить отступающую сторону.
    if (battle.pendingRetreatRequest) {
        // Двойной щелчок одного и того же игрока не создаёт вторую просьбу об отступлении.
        if (Number(battle.pendingRetreatRequest.playerID) === playerId) return;
        return sendError(playerId, "battleRetreatPending", "Другой игрок уже запросил отступление.");
    }
    // При совместной атаке важно запомнить, кто именно хочет выйти. Его союзник может продолжить бой.
    battle.pendingRetreatRequest = { playerID: playerId, side, participantID: participant ? playerId : null };
    // A roll is only committed once every required player is ready. While one
    // player is waiting in await_rolls, another may still request retreat and
    // receive the confirmation immediately, even after pressing the roll button.
    // Если расчёт броска ещё не начался, можно сразу запросить подтверждение. Иначе решение дождётся результата
    // раунда.
    if (battle.status === "await_rolls") {
        battle.status = "await_retreat_confirmation";
        battle.retreatingSide = side;
    }
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, battle.status === "rolling" ? "retreatQueued" : "retreatConfirmation");
}

// По ответу другой стороны разрешает отступление, продолжает бой или переходит к выстрелу вслед. Ответ о бое
// отправляет участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_respondBattleRetreat(socket, request) {
    const playerId = Number(getPlayerId(socket));
    // Сверяем ответ с открытым запросом этого боя.
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    const pending = battle?.pendingRetreatRequest;
    // Подтверждение ждём от самого отступающего. Соперник не может вывести его войска своей командой.
    if (!battle || battle.status !== "await_retreat_confirmation" || !pending || Number(pending.playerID) !== playerId) {
        return sendError(playerId, "battleRetreatUnavailable", "Сейчас вы не принимаете решение об отступлении.");
    }
    // После отказа от отступления оба игрока подтверждают готовность заново. Прежние нажатия не запускают бросок.
    if (!request.accept) {
        delete battle.pendingRetreatRequest;
        battle.status = "await_rolls";
        battle.retreatingSide = null;
        battle.rollReadyPlayers = [];
        await saveActiveBattle(roomInfo, battle);
        return broadcastBattle(roomInfo, battle, "retreatDeclined");
    }
    // Запоминаем последний засчитанный раунд, чтобы при отходе сохранить понесённые к этому моменту потери.
    battle.retreatAfterRound = battle.rounds.length;
    battle.pendingRetreatRequest = null;
    // retreatingPlayer — участник, попросивший об отходе.
    const retreatingPlayer = getPlayer(roomInfo, playerId);
    // retreatingBoss — босс, которому нужно выбрать убежище.
    const retreatingBoss = pending.participantID && battle.isDoubleAttack
        // Если атакуют двое, учитываем только босса уходящего игрока.
        ? battle.attacker.participants?.find(item => Number(item.playerID) === playerId)?.boss
        // При одиночной атаке смотрим, взял ли нападающий босса с собой или стоял ли босс на защите.
        : pending.side === "attacker" ? battle.selectedBoss : battle.initialDefender.boss;
    // При уходе босса его владелец теряет одно очко славы. При нуле долг за отступление не возникает.
    if (retreatingBoss && retreatingPlayer) {
        // За отступление снимаем одно очко славы. Меньше нуля стать не может.
        retreatingPlayer.gloryPoints = Math.max(0, (Number(retreatingPlayer.gloryPoints) || 0) - 1);
        await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
        logRoom(roomInfo.id, "BOSS_RETREATED_GLORY_LOSS", { playerID: playerId, gloryPoints: retreatingPlayer.gloryPoints });
    }
    // Заново проверяем соседей на случай, если защите стало некуда отойти. Тогда бой возвращается к броскам.
    if (pending.side === "defender") {
        battle.retreatOptions = ownedNeighbors(roomInfo, mapForRoom(roomInfo), battle.defenderID, battle.toTerrID);
        if (!battle.retreatOptions.length) {
            battle.status = "await_rolls";
            battle.retreatingSide = null;
            await saveActiveBattle(roomInfo, battle);
            return sendError(playerId, "battleNoRetreat", "Нет своей соседней территории для отступления. Придётся продолжить бой.");
        }
        // Теперь решение за защитником. На карте подсветятся только доступные ему направления.
        battle.status = "await_retreat_destination";
        battle.retreatingSide = "defender";
        await saveActiveBattle(roomInfo, battle);
        return broadcastBattle(roomInfo, battle, "chooseRetreatDestination");
    }
    // checkpoint — состояние, от которого продолжается обработка.
    const checkpoint = Number(battle.retreatAfterRound ?? battle.rounds.length);
    // В совместной атаке один союзник может отойти первым, пока второй продолжает сражаться.
    if (pending.participantID && battle.isDoubleAttack) {
        // alreadyRetreated — отметка предыдущего отступления.
        const alreadyRetreated = (battle.attacker.participants ?? []).some(item => item.retreated);
        if (!alreadyRetreated) {
            // attacker — атакующая сторона и её состав.
            const attacker = sideAtRound(battle, "attacker", checkpoint);
            // participant — вклад одного союзника в общую атаку.
            const participant = attacker.participants?.find(item => Number(item.playerID) === Number(pending.participantID));
            // Ушедшая группа больше не участвует в бросках. В истории сохраняем её владельца для расчёта возврата людей.
            if (!participant) return sendError(playerId, "battleRetreatUnavailable", "Не удалось определить отступающий отряд.");
            participant.retreated = true;
            syncCombinedAttacker(attacker);
            battle.retreatedParticipants ??= [];
            if (!battle.retreatedParticipants.map(Number).includes(Number(pending.participantID))) {
                battle.retreatedParticipants.push(Number(pending.participantID));
            }
            // Записываем новый состав в тот момент, до которого дошёл бой. До первого броска это исходный отряд.
            if (checkpoint > 0 && battle.rounds[checkpoint - 1]) battle.rounds[checkpoint - 1].attackerAfter = structuredClone(attacker);
            else battle.initialAttacker = structuredClone(attacker);
            battle.attacker = attacker;
            // Если выстрела при выходе союзника нет, записываем отсутствие стрелка и номер уходящего участника.
            battle.backshotResult = { shooterID: null, retreatingPlayerID: Number(pending.participantID),
                // Отмечаем, что бросков, попаданий и потерь при этом не было.
                retreatingSide: "attacker", shoot: false, dice: [], hits: 0, losses: 0, skipped: true,
                reason: "firstDoubleAttackerRetreated" };
            // Если остался союзник, он может продолжить атаку.
            return continueAfterDoubleAttackRetreat(roomInfo, battle, checkpoint);
        }
    }
    const defenderID = Number(battle.defender?.playerID ?? battle.targetOwnerBefore);
    // Сохраняем ожидаемое решение защитника, который может выстрелить вслед уходящему нападающему.
    battle.pendingBackshot = { shooterID: defenderID, retreatingSide: "attacker", retreatingPlayerID: playerId, participantID: pending.participantID };
    // Если уходит вся атака, защитник решает, стрелять ли вслед.
    battle.status = "await_backshot_decision";
    battle.retreatingSide = "attacker";
    // Для полиции сразу применяем выстрел вслед. У неё нет окна с выбором.
    if (defenderID < 0) return resolveBattleBackshot(roomInfo, battle, defenderID, true);
    // Игроку показываем вопрос после сохранения стадии, на которой разрешён его ответ.
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "backshotDecision");
}

// Когда один из союзников уходит, проверяет остаток войск и продолжает либо завершает бой. Ответ о бое
// отправляет участникам. Отдельных данных вызывающему коду не передаёт.
async function continueAfterDoubleAttackRetreat(roomInfo, battle, checkpoint) {
    // Определяем, кто из союзников ещё может сражаться.
    const stillFighting = battle.attacker.participants?.filter(item => !item.retreated
        && (Number(item.bandits) + (item.generals?.length ?? 0) + Number(item.boss)) > 0) ?? [];
    // Если очередь была за ушедшим, право броска получает оставшийся союзник.
    if (stillFighting.length) {
        if (!stillFighting.some(item => Number(item.playerID) === Number(battle.nextAttackerRollerID))) {
            battle.nextAttackerRollerID = Number(stillFighting[0].playerID);
        }
        // Закрываем предыдущий выбор и заново собираем готовность для следующего раунда.
        battle.pendingBackshot = null;
        battle.status = "await_rolls";
        battle.retreatingSide = null;
        battle.rollReadyPlayers = [];
        await saveActiveBattle(roomInfo, battle);
        return broadcastBattle(roomInfo, battle, "backshotResolved");
    }
    // Когда больше некому атаковать, передаём результат в обычный расчёт отступления.
    battle.status = "resolving_retreat";
    return finishBattle(roomInfo, battle, { retreatSide: "attacker", afterRound: checkpoint });
}

// По решению стрелка проверяет право на выстрел вслед и запускает расчёт его последствий. Ответ о бое
// отправляет участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_respondBattleBackshot(socket, request) {
    const playerId = Number(getPlayerId(socket));
    // Выясняем, какая сторона ждёт решения и должен ли вместо игрока отвечать сервер за полицию.
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    const pending = battle?.pendingBackshot;
    const policeBackshot = battle && pending && pending.retreatingSide === "attacker"
        && Number(battle.targetOwnerBefore) < 0;
    // Стрелять может только назначенная сторона и только пока решение ещё не принято.
    if (!battle || battle.status !== "await_backshot_decision" || !pending
        || (!policeBackshot && Number(pending.shooterID) !== playerId)) {
        return sendError(playerId, "battleBackshotUnavailable", "Сейчас вы не принимаете решение о выстреле в спину.");
    }
    // Полицейский ответ всегда означает выстрел, поэтому можно сразу применить потери.
    if (policeBackshot) {
        const policeID = Number(battle.targetOwnerBefore);
        return resolveBattleBackshot(roomInfo, battle, policeID, true);
    }
    // Для обычного защитника или нападающего учитываем его собственное решение.
    return resolveBattleBackshot(roomInfo, battle, playerId, Boolean(request.shoot));
}

// При отступлении определяет потери от выстрела вслед и дальнейшую судьбу боя. Ответ о бое отправляет
// участникам. Отдельных данных вызывающему коду не передаёт.
async function resolveBattleBackshot(roomInfo, battle, shooterID, shoot) {
    const pending = battle.pendingBackshot;
    // Берём составы на момент отхода. Стреляет противоположная сторона по уходящим людям.
    const checkpoint = Number(battle.retreatAfterRound ?? battle.rounds.length);
    // Для выстрела вслед возвращает копию отряда на момент просьбы об отступлении.
    const sideAtCheckpoint = sideName => checkpoint === 0
        ? structuredClone(battle[sideName === "attacker" ? "initialAttacker" : "initialDefender"])
        : structuredClone(battle.rounds[checkpoint - 1]?.[sideName === "attacker" ? "attackerAfter" : "defenderAfter"] ?? battle[sideName]);
    // shooterSide — участник, который может выстрелить вслед.
    const shooterSide = sideAtCheckpoint(pending.retreatingSide === "attacker" ? "defender" : "attacker");
    // В diceCount считаем кубики за бандитов по порогам 5, 10 и 20, затем добавляем командиров. Всего разрешено не
    // больше пяти.
    let diceCount = Math.min(5, (shooterSide.bandits > 0 ? (shooterSide.bandits <= 5 ? 1 : shooterSide.bandits <= 10 ? 2 : shooterSide.bandits <= 20 ? 3 : 4) : 0)
        + Number(shooterSide.bossCount ?? Boolean(shooterSide.boss)) + (shooterSide.generals?.length ?? 0));
    // Если игрок решил стрелять и есть кубики, функция для каждого броска вернёт случайное целое от 1 до 6. Иначе
    // список dice останется пустым.
    const dice = shoot && diceCount > 0 ? Array.from({ length: diceCount }, () => Math.floor(Math.random() * 6) + 1) : [];
    const hits = dice.filter(value => value >= 4).length;
    const retreatSide = sideAtCheckpoint(pending.retreatingSide);
    // remainingHits — сколько попаданий ещё нужно распределить.
    let remainingHits = hits;
    // При общем нападении выстрел вслед касается только уходящего союзника. Оставшийся отряд от него потерь не
    // несёт.
    if (pending.participantID && battle.isDoubleAttack) {
        const participant = retreatSide.participants?.find(item => Number(item.playerID) === Number(pending.participantID));
        if (participant) { const loss = Math.min(participant.bandits, remainingHits); participant.bandits -= loss; remainingHits -= loss; participant.retreated = true; }
        syncCombinedAttacker(retreatSide);
        battle.attacker = retreatSide;
    // В одиночном отряде снимаем не больше бандитов, чем осталось. Избыточные попадания не переносятся на
    // командиров.
    } else {
        // lost — сколько бойцов убираем за оставшиеся попадания.
        const lost = Math.min(Number(retreatSide.bandits) || 0, remainingHits);
        retreatSide.bandits -= lost;
        remainingHits -= lost;
        if (pending.retreatingSide === "attacker") battle.attacker = retreatSide;
        else battle.defender = retreatSide;
    }
    // Чтобы итоговый расчёт учёл выстрел, меняем состав в последнем раунде или в исходной записи при уходе до
    // бросков.
    if (checkpoint > 0 && battle.rounds[checkpoint - 1]) {
        // Обновляем нужную сторону в раунде, после которого попросили отступить. Из номера раунда вычитаем один для
        // индекса в списке.
        battle.rounds[checkpoint - 1][pending.retreatingSide === "attacker" ? "attackerAfter" : "defenderAfter"] = structuredClone(retreatSide);
    } else if (pending.retreatingSide === "attacker") {
        battle.initialAttacker = structuredClone(retreatSide);
    } else {
        battle.initialDefender = structuredClone(retreatSide);
    }
    // Запоминаем стрелка и отступающего игрока вместе с результатом решения для экрана боя.
    battle.backshotResult = { shooterID, retreatingPlayerID: Number(pending.retreatingPlayerID),
        retreatingSide: pending.retreatingSide, shoot, dice, hits, losses: hits - remainingHits };
    // Ответ принят. Если отступил только один союзник, оставшемуся ещё может предстоять новый раунд.
    battle.pendingBackshot = null;
    if (pending.participantID && battle.isDoubleAttack) {
        battle.retreatedParticipants ??= [];
        if (!battle.retreatedParticipants.map(Number).includes(Number(pending.participantID))) {
            battle.retreatedParticipants.push(Number(pending.participantID));
        }
        return continueAfterDoubleAttackRetreat(roomInfo, battle, checkpoint);
    }
    // Для защиты важны место отхода и возможность мирно уступить землю.
    if (pending.retreatingSide === "defender") {
        // Только уход без выстрела до первого раунда с территории игрока позволяет не учитывать это нападение в
        // напряжении полиции.
        if (!shoot && checkpoint === 0 && Number(battle.targetOwnerBefore) > 0) {
            suppressPeacefulRetreatPoliceEscalation(roomInfo);
        }
        // Защита уходит в выбранное место, а нападавшие при отступлении возвращаются на исходную землю.
        return finishBattle(roomInfo, battle, { retreatSide: "defender", afterRound: checkpoint, destination: battle.retreatDestination });
    }
    return finishBattle(roomInfo, battle, { retreatSide: "attacker", afterRound: checkpoint });
}

// После щелчка по карте проверяет выбранное место отхода и завершает отступление. Ответ о бое отправляет
// участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_chooseBattleRetreat(socket, request) {
    // Место для отхода должно входить в список, предложенный этому защитнику в этом бою.
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    // Принимаем место отхода лишь в момент, когда защитник действительно должен выбрать территорию.
    if (!battle || battle.status !== "await_retreat_destination" || battle.retreatingSide !== "defender"
        || playerId !== battle.defenderID || !battle.retreatOptions.includes(numericId(request.territoryID))) {
        return sendError(playerId, "battleBadRetreatDestination", "Выберите доступную свою соседнюю территорию.");
    }
    // Направление выбрано. Теперь ждём, даст ли противник спокойно уйти.
    battle.retreatDestination = numericId(request.territoryID);
    // После выбора места отхода защитником ждём решения нападающего о выстреле вслед.
    battle.pendingBackshot = { shooterID: Number(battle.attackerID), retreatingSide: "defender", retreatingPlayerID: playerId };
    battle.status = "await_backshot_decision";
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "backshotDecision");
}

// Для восстановления боя возвращает копию отряда в начале боя или после указанного раунда.
function sideAtRound(battle, side, afterRound) {
    // До первого броска возвращаем исходный отряд. После бросков берём копию состава на конец выбранного раунда,
    // чтобы не переписать саму историю.
    if (afterRound === 0) return structuredClone(battle[side === "attacker" ? "initialAttacker" : "initialDefender"]);
    const round = battle.rounds[afterRound - 1];
    // Для остальных раундов возвращаем копию войск выбранной стороны после указанного броска.
    return structuredClone(round[side === "attacker" ? "attackerAfter" : "defenderAfter"]);
}

// При переносе потерь на карту убирает выбывших генералов и при необходимости перемещает уцелевших. Значение не
// возвращает.
function removeLostGenerals(player, originalIndexes, lostIndexes, destination = null) {
    const lost = new Set(lostIndexes);
    // Удаляем по прежним номерам, пока порядок списка ещё соответствует началу боя.
    let newIndex = 0;
    player.generals = player.generals.filter((general, oldIndex) => {
        if (lost.has(oldIndex)) return false;
        // Выживших участников переносим только при указанном месте назначения.
        if (originalIndexes.includes(oldIndex) && destination !== null) general.pos = destination;
        // Счётчик растёт для выживших. Здесь его значение дальше не используется.
        newIndex += 1;
        // Остальные командиры остаются у своего хозяина.
        return true;
    });
}

// После удаления генералов возвращает новый индекс уцелевшего с учётом удалённых перед ним.
// Индекс — это место в массиве с отсчётом от нуля. После удаления более ранних записей уцелевшие сдвигаются
// влево.
function currentGeneralIndex(originalIndex, lostIndexes) {
    // После удаления погибших у каждого выжившего номер уменьшается на число потерь перед ним в списке.
    return originalIndex - lostIndexes.filter(index => index < originalIndex).length;
}

// При поиске пути возвращает true, если территория существует и принадлежит игроку. Само присутствие фигур здесь
// не проверяется.
function territoryHasPlayerUnit(roomInfo, player, territoryId) {
    // Для выбора пути важна принадлежность земли игроку. Наличие на ней конкретной фигуры здесь не проверяется.
    const territory = getTerritory(roomInfo, territoryId);
    // Здесь достаточно проверить владельца территории. Численность отряда в эту проверку не входит.
    return Boolean(territory && numericId(territory.owner) === numericId(player.id));
}

// Перед спасением босса обходит карту по шагам и возвращает список возможных убежищ.
function bossRetreatOptions(roomInfo, map, playerId, origin, maxSteps = 2) {
    // Начальный участок уже посещён. Иначе короткая петля на карте предложила бы боссу вернуться в место боя.
    const visited = new Set([numericId(origin)]);
    // В frontier сначала только исходная территория, затем здесь будут места на одинаковом расстоянии от неё.
    let frontier = [numericId(origin)];
    // Ищем пути длиной до двух переходов по своим участкам. Повторно идти через уже проверенную территорию
    // незачем, даже если к ней ведут несколько дорог.
    const results = [];
    for (let step = 1; step <= maxSteps; step += 1) {
        const next = [];
        for (const current of frontier) {
            // neighborId — номер очередной соседней территории.
            for (const neighborId of neighbors(map, current)) {
                const id = numericId(neighborId);
                if (visited.has(id) || !territoryHasPlayerUnit(roomInfo, getPlayer(roomInfo, playerId), id)) continue;
                visited.add(id);
                next.push(id);
                results.push(id);
            }
        }
        frontier = next;
    }
    return results;
}

// После боя проверяет оставшиеся жизни. При нуле или меньшем числе игрок выбывает, его территории освобождаются
// и фигуры снимаются. Изменяет данные на месте, ничего не возвращает.
function promoteOrEliminate(roomInfo, player, territoriesState) {
    // Если число жизней некорректно или босс ещё жив, оставляем состояние игрока как есть.
    if (!Number.isFinite(Number(player.life)) || Number(player.life) > 0) return;
    // Boss death without a successor permanently eliminates the player.
    // Generals, bandits and prisoners do not transfer to another owner.
    // По очереди проверяем все земли карты. В territory находится проверяемая территория.
    for (const territory of territoriesState) {
        // Освобождаем только земли выбывшего игрока. Владения соседей оставляем без изменений.
        if (numericId(territory.owner) === numericId(player.id)) {
            // Номер владельца 0 делает землю свободной.
            territory.owner = 0;
            // Снимаем весь гарнизон выбывшего игрока.
            territory.bandits = 0;
            // Никто из снятых бандитов больше не может действовать на этой территории.
            territory.activeBandits = 0;
        }
    }
    // Отмечаем выбывшего игрока, чтобы очередь ходов могла его пропустить.
    player.eliminated = true;
    // У выбывшего игрока больше нет генералов.
    player.generals = [];
    // Очищаем и список заключённых, чтобы их потом не вернули на карту.
    player.prisoners = [];
    // Убираем босса с карты и запрещаем ему действовать.
    player.boss = { pos: null, active: false };
}

// После одиночного боя применяет потери, отступления и захват, начисляет награды и оповещает комнату.
// Совместный бой передаёт отдельной функции. Ответ о бое отправляет участникам. Отдельных данных вызывающему
// коду не передаёт.
async function finishBattle(roomInfo, battle, resolution) {
    // Повторное сообщение о завершении не должно заново начислить славу или снять войска.
    if (battle.status === "complete") return;
    // Для двух армий нужно вернуть людей разным владельцам и отдельно учесть вклад помощника.
    if (battle.isDoubleAttack) return finishDoubleBattle(roomInfo, battle, resolution);
    // Сначала разыгрываем последствия на копиях. Обе территории должны принадлежать одной версии карты.
    const territoriesState = structuredClone(roomInfo.territoriesState);
    const playersState = structuredClone(roomInfo.playersState);
    const source = getTerritory({ territoriesState }, battle.fromTerrID);
    const target = getTerritory({ territoriesState }, battle.toTerrID);
    // Даже если победитель сменит хозяина участка, нам понадобятся прежний владелец и его фигуры.
    const targetOwnerBeforeBattle = numericId(target.owner);
    const attackerPlayer = getPlayer({ playersState }, battle.attackerID);
    const defenderPlayer = battle.defenderID ? getPlayer({ playersState }, battle.defenderID) : null;
    // Отступление фиксирует конкретный момент боя. Всё, что произошло после него, не должно влиять на карту.
    const checkpoint = resolution.retreatSide
        ? Number(resolution.afterRound)
        : battle.rounds.length;
    // Для пустой земли берём состав до бросков. В остальных случаях восстанавливаем обе стороны с потерями к
    // выбранному раунду.
    const attacker = resolution.captureEmpty
        ? structuredClone(battle.initialAttacker)
        : sideAtRound(battle, "attacker", checkpoint);
    // defender — защищающаяся сторона и её состав.
    const defender = resolution.captureEmpty
        ? structuredClone(battle.initialDefender)
        : sideAtRound(battle, "defender", checkpoint);

    // Убираем из дома всех ушедших в атаку. Позже добавим назад только тех, кто действительно вернулся.
    const sourceBanditsRemaining = Math.max(0, (Number(source.bandits) || 0) - battle.selectedBandits);
    source.bandits = sourceBanditsRemaining;
    source.activeBandits = source.bandits;
    // В старой записи боя мог сохраниться номер лишь одного генерала. Для расчёта потерь нужен список даже при
    // одном командире.
    const selectedGeneralIndexes = battle.selectedGeneralIndexes
        ?? (battle.selectedGeneralIndex === null || battle.selectedGeneralIndex === undefined ? [] : [battle.selectedGeneralIndex]);
    // Сравниваем начальные списки с выжившими. Выбывших удаляем у их хозяев до переноса оставшихся фигур.
    const lostAttackerGenerals = battle.initialAttacker.generals.filter(index => !attacker.generals.includes(index));
    // lostDefenderGenerals — выбывшие генералы для пересчёта позиций в списке.
    const lostDefenderGenerals = battle.initialDefender.generals.filter(index => !defender.generals.includes(index));
    removeLostGenerals(attackerPlayer, battle.initialAttacker.generals, lostAttackerGenerals);
    if (defenderPlayer) removeLostGenerals(defenderPlayer, battle.initialDefender.generals, lostDefenderGenerals);
    // При смене территории направляет туда оставшихся генералов нападающего. Значение не возвращает.
    const moveAttackerGenerals = destination => {
        // Номера в бою относятся к старому списку. Если погиб первый генерал, прежний второй теперь стоит на первом
        // месте.
        for (const generalIndex of selectedGeneralIndexes) {
            if (!attacker.generals.includes(generalIndex)) continue;
            const mapped = currentGeneralIndex(generalIndex, lostAttackerGenerals);
            if (mapped >= 0 && attackerPlayer.generals[mapped]) attackerPlayer.generals[mapped].pos = destination;
        }
    };

    // Ранения переходят в карточки только тех игроков, чьи боссы были в бою.
    if (battle.selectedBoss) attackerPlayer.life = attacker.bossLife;
    if (defenderPlayer && battle.initialDefender.boss) defenderPlayer.life = defender.bossLife;
    // Отступившая сторона уступает участок противнику. Пустая земля сразу достаётся нападающему.
    const retreatingSide = resolution.retreatSide;
    let winner = resolution.winner ?? battle.winner;
    if (retreatingSide === "attacker") winner = "defender";
    if (retreatingSide === "defender") winner = "attacker";
    if (resolution.captureEmpty) winner = "attacker";

    // При отходе атакующих граница не меняется. Защита остаётся на месте, домой возвращаются уцелевшие
    // нападающие.
    if (retreatingSide === "attacker") {
        target.bandits = defender.bandits;
        target.activeBandits = defender.bandits;
        source.bandits += attacker.bandits;
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.fromTerrID;
    // Защитники уходят к своему гарнизону. Там нужно сложить оба отряда, иначе местные бандиты исчезнут.
    } else if (retreatingSide === "defender") {
        const destination = getTerritory({ territoriesState }, resolution.destination);
        destination.bandits = (Number(destination.bandits) || 0) + defender.bandits;
        destination.activeBandits = (Number(destination.activeBandits) || 0) + defender.bandits;
        // Уцелевшие командиры уходят вместе с защитниками. После потерь их номера в списке могли сдвинуться.
        for (const generalIndex of defender.generals) {
            const mappedIndex = currentGeneralIndex(generalIndex, lostDefenderGenerals);
            if (mappedIndex >= 0 && defenderPlayer.generals[mappedIndex]) defenderPlayer.generals[mappedIndex].pos = resolution.destination;
        }
        if (defender.boss && defenderPlayer.boss) defenderPlayer.boss.pos = resolution.destination;
        // Освободившуюся территорию занимают выжившие нападающие вместе с участвовавшими командирами.
        target.owner = battle.attackerID;
        target.bandits = attacker.bandits;
        target.activeBandits = attacker.bandits;
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.toTerrID;
        moveAttackerGenerals(battle.toTerrID);
    // При победе атакующего меняются и цвет участка на карте, и фигуры, которые смогут его защищать.
    } else if (winner === "attacker") {
        target.owner = battle.attackerID;
        target.bandits = attacker.bandits;
        target.activeBandits = attacker.bandits;
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.toTerrID;
        moveAttackerGenerals(battle.toTerrID);
        // Эта ветка повторно записывает ту же численность. Дополнительного подкрепления за победу над игроком нет.
        if (defenderPlayer) {
            target.bandits = attacker.bandits;
            target.activeBandits = attacker.bandits;
        }
    // Если защита победила или бой зашёл в тупик, она удерживает землю. Выжившие нападающие уходят домой.
    } else if (winner === "defender" || winner === "stalemate") {
        winner = "defender";
        target.bandits = defender.bandits;
        target.activeBandits = defender.bandits;
        source.bandits += attacker.bandits;
        moveAttackerGenerals(battle.fromTerrID);
        if (battle.selectedBoss && attacker.boss && attackerPlayer.boss) attackerPlayer.boss.pos = battle.fromTerrID;
    // Полиция удерживает участок даже при ничьей. На исходную территорию возвращается уцелевший отряд.
    } else if (targetOwnerBeforeBattle === -1 || targetOwnerBeforeBattle === -2) {
        winner = "defender";
        source.bandits += attacker.bandits;
        moveAttackerGenerals(battle.fromTerrID);
        if (battle.selectedBoss && attacker.boss && attackerPlayer.boss) attackerPlayer.boss.pos = battle.fromTerrID;
    // При таком исходе между обычными сторонами участок становится свободным и остаётся без гарнизона.
    } else {
        target.owner = 0;
        target.bandits = 0;
        target.activeBandits = 0;
    }

    // После неудачного штурма полиция восстанавливает гарнизон до размера, заданного правилами комнаты.
    if ((targetOwnerBeforeBattle === -1 || targetOwnerBeforeBattle === -2) && winner !== "attacker") {
        const garrison = configuredPoliceGarrison(roomInfo, targetOwnerBeforeBattle);
        target.owner = targetOwnerBeforeBattle;
        target.bandits = garrison;
        target.activeBandits = garrison;
    // После удачного штурма на месте полиции остаётся отряд победителя.
    } else if (targetOwnerBeforeBattle === -1 || targetOwnerBeforeBattle === -2) {
        target.owner = battle.attackerID;
        target.bandits = attacker.bandits;
        target.activeBandits = attacker.bandits;
    }

    // Проверяем положение вернувшихся командиров и обновляем доступный гарнизон уже с учётом отступивших
    // бандитов.
    if (retreatingSide === "attacker") {
        moveAttackerGenerals(battle.fromTerrID);
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.fromTerrID;
    }
    source.activeBandits = source.bandits;

    // Именно падение департамента может вызвать появление полиции на другом участке карты.
    if (targetOwnerBeforeBattle === -2 && winner === "attacker") {
        resolveCapturedDepartment(roomInfo, territoriesState, playersState, target.id, attackerPlayer.id);
    }

    // После боя отдельно проверяем судьбу каждого игрока, чей босс мог погибнуть.
    promoteOrEliminate({ territoriesState }, attackerPlayer, territoriesState);
    if (defenderPlayer) promoteOrEliminate({ territoriesState }, defenderPlayer, territoriesState);
    // Даже при приказе уйти полностью участок освобождается, только если на нём не осталось ни бандитов, ни
    // генерала, ни босса.
    if (battle.abandonTerritory && source.bandits === 0
        && !attackerPlayer.generals.some(general => Number(general.pos) === Number(battle.fromTerrID))
        && Number(attackerPlayer.boss?.pos) !== Number(battle.fromTerrID)) {
        source.owner = 0;
        source.activeBandits = 0;
    }

    // Раненых боссов может быть несколько. Бой останется открытым, пока каждый из них не получит место для
    // отхода.
    const pendingBossRetreat = [];
    // По очереди проверяем нападение и защиту. sideName обозначает сторону, side содержит отряд, player — его
    // владельца.
    for (const [sideName, side, player] of [["attacker", attacker, attackerPlayer], ["defender", defender, defenderPlayer]]) {
        // Спасение нужно раненому боссу, у которого ещё есть жизнь.
        if (!player || !side.bossWounded || side.bossLife <= 0) continue;
        // Победивший нападающий ищет путь от захваченной цели, проигравший от своего участка. Для защитника отсчёт
        // начинается с места боя.
        const origin = sideName === "attacker"
            ? (winner === "attacker" ? battle.toTerrID : battle.fromTerrID)
            : battle.toTerrID;
        // Ищем убежища уже с учётом смены границ. Только доступные на этой карте места можно предложить игроку.
        const battleRoomState = { ...roomInfo, territoriesState, playersState };
        const options = bossRetreatOptions(battleRoomState, mapForRoom(roomInfo), player.id, origin, 2);
        if (options.length) pendingBossRetreat.push({ playerID: player.id, side: sideName, origin, options });
        // Без пути отхода раненый босс погибает. Применяем обычные последствия его гибели.
        else {
            player.life = 0;
            promoteOrEliminate({ territoriesState }, player, territoriesState);
        }
    }

    // Собираем начисления для итогового окна и меняем очки в той же копии игроков, что и потери.
    const gloryAwards = [];
    const gloryRoom = { ...roomInfo, playersState, gameState: roomInfo.gameState };
    // За участок полиции победитель получает награду из настроек, по умолчанию два очка славы.
    if (winner === "attacker" && targetOwnerBeforeBattle === -1) {
        const award = awardGlory(gloryRoom, attackerPlayer.id, Number(roomInfo.gameSettings?.policeStationGlory ?? 2), "policeStationCaptured");
        if (award) gloryAwards.push(award);
    // Департамент даёт отдельную награду, по умолчанию три очка.
    } else if (winner === "attacker" && targetOwnerBeforeBattle === -2) {
        const award = awardGlory(gloryRoom, attackerPlayer.id, Number(roomInfo.gameSettings?.policeDepartmentGlory ?? 3), "policeDepartmentCaptured");
        if (award) gloryAwards.push(award);
    }

    // За события после выбранного момента отступления очки не положены.
    const scoredRounds = battle.rounds.slice(0, checkpoint);
    for (const round of scoredRounds) {
        // Ранение босса защитника стоит одно очко нападающему, смертельное попадание даёт ещё одно.
        if (round.defenderLosses?.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, attackerPlayer.id,
                1 + (round.defenderLosses.bossKilled ? 1 : 0), round.defenderLosses.bossKilled ? "bossKilled" : "bossDamaged");
            if (award) gloryAwards.push(award);
        }
        // Защитник получает такую же награду за попадание в босса нападающих.
        if (round.attackerLosses?.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, defenderPlayer.id,
                1 + (round.attackerLosses.bossKilled ? 1 : 0), round.attackerLosses.bossKilled ? "bossKilled" : "bossDamaged");
            if (award) gloryAwards.push(award);
        }
    }
    // Чтобы определить победу в меньшинстве, сравниваем силы до первого броска. Потери в бою не должны превращать
    // сильную защиту в слабую задним числом.
    if (winner === "defender" && defenderPlayer) {
        const defenderStart = battle.initialDefender.bandits + battle.initialDefender.generals.length + Number(battle.initialDefender.boss);
        const attackerStart = battle.initialAttacker.bandits + battle.initialAttacker.generals.length + Number(battle.initialAttacker.boss);
        if (defenderStart < attackerStart) {
            const award = awardGlory(gloryRoom, defenderPlayer.id, 1, "defendedInMinority");
            if (award) gloryAwards.push(award);
        }
    }

    // При незавершённом спасении босса оставляем бой открытым. Для истории сохраняем только засчитанные раунды.
    const stage = pendingBossRetreat.length ? "await_boss_retreat" : "complete";
    const completedBattle = {
        ...battle,
        rounds: resolution.retreatSide ? battle.rounds.slice(0, checkpoint) : battle.rounds,
        // По этим данным экран покажет победителя, момент ухода, награды и оставшиеся силы обеих сторон.
        status: stage,
        winner,
        appliedAfterRound: checkpoint,
        retreatingSide: retreatingSide ?? null,
        pendingBossRetreat,
        gloryAwards,
        finalAttacker: attacker,
        finalDefender: defender
    };
    // При окончательном результате освобождаем комнату для следующей атаки.
    await saveActiveBattle(roomInfo, stage === "complete" ? null : completedBattle);

    // Отправляем либо итог, либо доступные пути спасения. В журнале отмечаем, удалось ли сохранить изменения.
    const saved = await persistAndBroadcast(roomInfo, completedBattle,
        pendingBossRetreat.length ? "bossRetreatChoices" : "battleComplete", territoriesState, playersState);
    logBattleResult(roomInfo, battle, completedBattle, saved);
    // Нельзя продвигать задание за бой, результат которого не удалось записать.
    if (saved && roomInfo.questState) {
        await recordBattleQuestEvidence(roomInfo, battle, completedBattle);
    }
    // Закончив бой, переводим партию дальше, если результат сохранён и победитель игры ещё не объявлен.
    if (saved && stage === "complete" && !roomInfo.gameState.gloryWinner) await advanceRoomPhase(roomInfo, "attack");
    // Ожидание выбора босса уже записано. Этот пустой блок сам никаких действий не запускает.
    if (saved && pendingBossRetreat.length) {
        // State is saved first; the wounded Boss owner then chooses a reachable territory.
    }
}

// После совместного боя применяет потери каждого союзника, определяет владельца цели и готовит раздел славы.
// После завершения не передаёт вызывающему коду отдельного результата.
async function finishDoubleBattle(roomInfo, battle, resolution) {
    // Считаем итог на общей копии карты. Изменения первой группы должны быть видны при размещении второй.
    const territoriesState = structuredClone(roomInfo.territoriesState);
    const playersState = structuredClone(roomInfo.playersState);
    // При расчёте общего итога возвращает территорию из изменяемой копии карты или undefined.
    const getT = id => territoriesState.find(item => numericId(item.id) === numericId(id));
    // При расчёте общего итога возвращает игрока из изменяемого списка или undefined.
    const getP = id => playersState.find(item => numericId(item.id) === numericId(id));
    const target = getT(battle.toTerrID);
    // Нулевая отметка означает уход до бросков. Для более поздней отметки берём итог соответствующего раунда.
    const checkpoint = Number(resolution.afterRound ?? battle.rounds.length);
    const roundState = checkpoint === battle.rounds.length
        ? structuredClone(battle.attacker)
        : checkpoint === 0 ? battle.initialAttacker : battle.rounds[checkpoint - 1]?.attackerAfter ?? battle.attacker;
    // Для каждого союзника нужны две группы данных. По начальному составу снимаем ушедших из дома, по конечному
    // размещаем выживших.
    const participants = structuredClone(roundState.participants ?? battle.attacker.participants);
    const initial = battle.initialAttacker.participants ?? [];
    // Уход защиты и занятие пустой земли тоже дают атакующим победу. Ничья отдельно влияет на владельца цели.
    const outcome = resolution.retreatSide === "defender" ? "attacker" : resolution.retreatSide === "attacker" ? "defender" : (resolution.winner ?? battle.winner);
    const attackerWon = Boolean(resolution.captureEmpty || resolution.retreatSide === "defender" || outcome === "attacker");
    const draw = outcome === "draw";
    // Потери защиты берём за те же раунды, что и потери нападающих.
    const defender = resolution.captureEmpty ? structuredClone(battle.initialDefender)
        : checkpoint === 0 ? structuredClone(battle.initialDefender)
            : structuredClone(battle.rounds[checkpoint - 1]?.defenderAfter ?? battle.defender);
    // Убираем погибших командиров и переносим ранения босса в карточку защитника, если цель принадлежала игроку.
    const lostDefenderGenerals = battle.initialDefender.generals.filter(index => !defender.generals.includes(index));
    const defenderPlayer = battle.defenderID ? getP(battle.defenderID) : null;
    if (defenderPlayer) removeLostGenerals(defenderPlayer, battle.initialDefender.generals, lostDefenderGenerals);
    if (defenderPlayer && battle.initialDefender.boss) defenderPlayer.life = defender.bossLife;
    // При отступлении защитников добавляем уцелевших к гарнизону убежища и освобождаем место для победителя.
    if (resolution.retreatSide === "defender") {
        const dest = getT(resolution.destination);
        if (dest) {
            dest.bandits = (Number(dest.bandits) || 0) + defender.bandits;
            dest.activeBandits = dest.bandits;
            for (const idx of defender.generals) { const mapped = currentGeneralIndex(idx, lostDefenderGenerals); if (defenderPlayer.generals[mapped]) defenderPlayer.generals[mapped].pos = dest.id; }
            if (defender.boss && defenderPlayer.boss) defenderPlayer.boss.pos = dest.id;
        }
        target.bandits = 0; target.activeBandits = 0;
    // Если защитники не ушли, на месте боя остаётся столько бандитов, сколько пережило засчитанные раунды.
    } else {
        target.bandits = defender.bandits; target.activeBandits = defender.bandits;
    }
    // У союзников разные исходные участки. Перед переносом каждой группы находим её владельца и состав до боя.
    const pendingBossRetreat = [];
    for (let i = 0; i < participants.length; i += 1) {
        const pstate = participants[i], initialPart = initial.find(item => Number(item.playerID) === Number(pstate.playerID));
        const player = getP(pstate.playerID), source = getT(pstate.territoryID);
        if (!player || !source || !initialPart) continue;
        // Вычитаем из дома весь отправленный отряд, иначе выжившие будут учитываться дважды.
        source.bandits = Math.max(0, (Number(source.bandits) || 0) - Number(initialPart.bandits));
        // Потери одного союзника не должны уменьшать список генералов или жизни босса другого.
        const lostGens = initialPart.generals.filter(idx => !pstate.generals.includes(idx));
        removeLostGenerals(player, initialPart.generals, lostGens);
        if (initialPart.boss) player.life = pstate.bossLife;
        // Только оставшийся в бою организатор занимает захваченную цель. Помощник и отступившие возвращаются на свои
        // участки.
        const isOrganizer = Number(pstate.playerID) === Number(battle.attackerID);
        const goesToTarget = attackerWon && isOrganizer && !pstate.retreated;
        const destination = goesToTarget ? target.id : source.id;
        // Добавляем выживших к тем, кто уже стоит в месте назначения.
        const dest = getT(destination);
        if (dest) {
            dest.bandits = (Number(dest.bandits) || 0) + pstate.bandits;
            dest.activeBandits = dest.bandits;
        }
        // Погибшие генералы сдвинули номера в списке игрока. Перед перемещением сверяем новый номер каждого
        // выжившего.
        for (const idx of pstate.generals) {
            const mapped = currentGeneralIndex(idx, lostGens);
            if (mapped >= 0 && player.generals[mapped]) player.generals[mapped].pos = destination;
        }
        // Раненого босса сначала помещаем с его группой и уже оттуда ищем убежище. Если пути нет, босс погибает.
        if ((pstate.boss || pstate.bossWounded) && player.boss) {
            player.boss.pos = destination;
            if (pstate.bossWounded && pstate.bossLife > 0) {
                const options = bossRetreatOptions({ ...roomInfo, territoriesState, playersState }, mapForRoom(roomInfo), player.id, destination, 2);
                if (options.length) pendingBossRetreat.push({ playerID: player.id, side: isOrganizer ? "attacker" : "ally", origin: destination, options });
                else { player.life = 0; promoteOrEliminate({ territoriesState }, player, territoriesState); }
            }
        }
        // После возврата выживших доступная численность дома должна совпадать с новым гарнизоном.
        source.activeBandits = source.bandits;
    }
    // После распределения фигур проверяем последствия гибели босса для каждого участника, включая защитника.
    for (const participant of participants) {
        const player = getP(participant.playerID);
        if (player) promoteOrEliminate({ territoriesState }, player, territoriesState);
    }
    if (defenderPlayer) promoteOrEliminate({ territoriesState }, defenderPlayer, territoriesState);
    // При ничьей полиция удерживает гарнизон, обычная земля освобождается. При победе союзников хозяином
    // записываем организатора.
    if (draw && Number(battle.targetOwnerBefore) < 0) {
        target.owner = Number(battle.targetOwnerBefore);
        target.bandits = configuredPoliceGarrison(roomInfo, battle.targetOwnerBefore);
        target.activeBandits = target.bandits;
    } else if (draw) { target.owner = 0; target.bandits = 0; target.activeBandits = 0; }
    else if (attackerWon) target.owner = Number(battle.attackerID);
    // Если полиция не побеждена, её силы восстанавливаются по настройкам комнаты.
    if ((Number(battle.targetOwnerBefore) === -1 || Number(battle.targetOwnerBefore) === -2) && !attackerWon) {
        const garrison = configuredPoliceGarrison(roomInfo, battle.targetOwnerBefore);
        target.owner = Number(battle.targetOwnerBefore);
        target.bandits = garrison;
        target.activeBandits = garrison;
    }
    // Защитнику с раненым боссом тоже даём выбрать путь отхода. Когда пути нет, применяется правило гибели босса.
    if (defenderPlayer && defender.bossWounded && defender.bossLife > 0) {
        const options = bossRetreatOptions({ ...roomInfo, territoriesState, playersState }, mapForRoom(roomInfo), defenderPlayer.id, battle.toTerrID, 2);
        if (options.length) pendingBossRetreat.push({ playerID: defenderPlayer.id, side: "defender", origin: battle.toTerrID, options });
        else { defenderPlayer.life = 0; promoteOrEliminate({ territoriesState }, defenderPlayer, territoriesState); }
    }
    // Занятие департамента двумя игроками вызывает те же последствия для карты, что и одиночный захват.
    if (Number(battle.targetOwnerBefore) === -2 && attackerWon) {
        resolveCapturedDepartment(roomInfo, territoriesState, playersState, target.id, battle.attackerID);
    }
    // Размер награды организатору определяется типом захваченного полицейского объекта.
    const gloryAwards = [];
    const gloryRoom = { ...roomInfo, playersState, gameState: roomInfo.gameState };
    if (attackerWon && Number(battle.targetOwnerBefore) === -1) {
        const award = awardGlory(gloryRoom, battle.attackerID, Number(roomInfo.gameSettings?.policeStationGlory ?? 2), "policeStationCaptured"); if (award) gloryAwards.push(award);
    } else if (attackerWon && Number(battle.targetOwnerBefore) === -2) {
        const award = awardGlory(gloryRoom, battle.attackerID, Number(roomInfo.gameSettings?.policeDepartmentGlory ?? 3), "policeDepartmentCaptured"); if (award) gloryAwards.push(award);
    }
    // В policeCaptureAward ищем первую награду организатора именно за взятие полицейского объекта.
    const policeCaptureAward = gloryAwards.find(award => Number(award.playerID) === Number(battle.attackerID)
        // Проверка возвращает true лишь для захвата участка или департамента.
        && ["policeStationCaptured", "policeDepartmentCaptured"].includes(award.reason));
    // У помощника нет доли автоматически. Запоминаем участников и награду, чтобы организатор мог решить, отдавать
    // ли одно очко.
    if (battle.isDoubleAttack && attackerWon && policeCaptureAward) {
        const helperID = (battle.coAttackerIDs ?? []).map(Number).find(id => id !== Number(battle.attackerID));
        if (helperID) {
            // Запоминаем организатора, союзника и награду, чтобы дать организатору выбор, делиться ли очком.
            battle.glorySharePending = { organizerID: Number(battle.attackerID), helperID,
                amount: policeCaptureAward.amount, reason: policeCaptureAward.reason };
            // Сохраняем ожидающий раздел славы вместе с номером боя, чтобы проверка победы дождалась решения.
            roomInfo.gameState.pendingDoubleAttackGlory = { battleID: battle.id, ...battle.glorySharePending };
        }
    }
    // Берём только состоявшиеся раунды. У союзников два отдельных босса, поэтому каждое попадание в них учитываем
    // у защиты отдельно.
    for (const round of battle.rounds.slice(0, checkpoint)) {
        for (const loss of round.attackerLosses?.byPlayer ?? []) if (loss.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, defenderPlayer.id, 1 + Number(loss.bossKilled), loss.bossKilled ? "bossKilled" : "bossDamaged"); if (award) gloryAwards.push(award);
        }
        if (round.defenderLosses?.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, battle.attackerID, 1 + Number(round.defenderLosses.bossKilled), round.defenderLosses.bossKilled ? "bossKilled" : "bossDamaged"); if (award) gloryAwards.push(award);
        }
    }
    // Для награды защитнику за победу в меньшинстве складываем начальные силы обоих нападающих.
    if (!attackerWon && !draw && defenderPlayer) {
        const defendersStart = battle.initialDefender.bandits + battle.initialDefender.generals.length + Number(battle.initialDefender.boss);
        const attackersStart = initial.reduce((sum, participant) => sum + participant.bandits + participant.generals.length + Number(participant.boss), 0);
        if (defendersStart < attackersStart) { const award = awardGlory(gloryRoom, defenderPlayer.id, 1, "defendedInMinority"); if (award) gloryAwards.push(award); }
    }
    // Сохраняем итог для окна боя. Если кто-то ещё выбирает убежище, его ответ должен найти этот бой в комнате.
    const completed = { ...battle, rounds: battle.rounds.slice(0, checkpoint), status: pendingBossRetreat.length ? "await_boss_retreat" : "complete",
        winner: draw ? "draw" : attackerWon ? "attacker" : "defender", appliedAfterRound: checkpoint,
        retreatingSide: resolution.retreatSide ?? null, pendingBossRetreat, gloryAwards, finalAttacker: roundState, finalDefender: defender };
    await saveActiveBattle(roomInfo, completed.status === "complete" ? null : completed);
    // Засчитываем действия для заданий только после сохранения общей карты и обеих армий.
    const saved = await persistAndBroadcast(roomInfo, completed, pendingBossRetreat.length ? "bossRetreatChoices" : "battleComplete", territoriesState, playersState);
    logBattleResult(roomInfo, battle, completed, saved);
    if (saved && roomInfo.questState) {
        await recordBattleQuestEvidence(roomInfo, battle, completed);
    }
    // Не завершаем фазу, пока кто-то спасает босса или уже объявлен победитель партии.
    if (saved && completed.status === "complete" && !roomInfo.gameState.gloryWinner) await advanceRoomPhase(roomInfo, "attack");
}

// После боя собирает факты об атаке и защите для проверки квестов участников. После завершения не передаёт
// вызывающему коду отдельного результата.
async function recordBattleQuestEvidence(roomInfo, battle, completed) {
    // Задания различают захват свободной земли, участка соперника и полицейского объекта. Тип цели определяем по
    // хозяину до боя.
    const target = roomInfo.territoriesState.find(item => Number(item.id) === Number(battle.toTerrID));
    const originalOwnerID = Number(battle.targetOwnerBefore);
    const policeTarget = originalOwnerID < 0;
    const targetWasPlayer = (roomInfo.playersState ?? []).some(player => Number(player.id) === originalOwnerID);
    const freeTarget = !policeTarget && !targetWasPlayer;
    // В attackerParticipants собираем отряды для проверки квестов. В одиночной атаке в список попадёт один участник.
    const attackerParticipants = battle.isDoubleAttack
        // У одиночной атаки один участник, у совместной два. У каждого будет свой результат задания, как и у
        // защитника.
        ? (battle.initialAttacker?.participants ?? [])
        : [{ playerID: Number(battle.attackerID), bandits: Number(battle.initialAttacker?.bandits) || 0,
            generals: battle.initialAttacker?.generals ?? [], boss: battle.initialAttacker?.boss }];
    const defenderPlayerID = Number(battle.defenderID);
    const playerIDs = [...attackerParticipants.map(item => Number(item.playerID)),
        // Добавляем защитника к участникам проверки только при положительном номере игрока. Полицейским квесты не
        // выдаются.
        ...(defenderPlayerID > 0 ? [defenderPlayerID] : [])];
    // Общие потери нужны для итогов боя. Для личных заданий дополнительно ведём отдельный счёт каждому
    // нападающему.
    // allAttackerBanditsLost — потери бандитов за весь бой на этой стороне.
    const allAttackerBanditsLost = (completed.rounds ?? []).reduce((sum, round) => sum + (Number(round.attackerLosses?.bandits) || 0), 0);
    // attackerKillsByPlayer — распределение потерь по нападающим для квестов.
    const attackerKillsByPlayer = new Map(attackerDamage(completed).map(score => [score.playerID, score.bandits]));
    // Соседние владения в том же районе помогают установить, кому принадлежал весь район до и после боя.
    const attackerWon = completed.winner === "attacker";
    const defenderWon = completed.winner === "defender";
    const oldOwner = originalOwnerID;
    const region = roomInfo.territoriesState.filter(item => Number(item.region) === Number(target?.region));
    // В oldOwnerHadMonopoly проверяем, владел ли прежний хозяин всем непустым районом. Проверка должна пройти для
    // каждой территории.
    const oldOwnerHadMonopoly = oldOwner > 0 && region.length > 0 && region.every(item =>
        // Для захваченной земли берём старого владельца, для остальных фактического. Результат сравнения показывает,
        // была ли земля его.
        (Number(item.id) === Number(battle.toTerrID) ? oldOwner : Number(item.owner)) === oldOwner);
    // Проверяем, завершил ли захват сбор района и вернул ли игрок утраченную землю. Только затем добавляем новый
    // захват в историю.
    const ownerAfterCaptureHasMonopoly = attackerWon && region.every(item => Number(item.id) === Number(target?.id) || Number(item.owner) === Number(battle.attackerID));
    const attackerRecaptured = Boolean(attackerWon && roomInfo.questState.recaptureWindows?.some(item =>
        Number(item.playerID) === Number(battle.attackerID) && Number(item.territoryID) === Number(battle.toTerrID)));
    if (attackerWon) await noteTerritoryCapture(roomInfo, battle.toTerrID, oldOwner, battle.attackerID, attackerRecaptured);
    // Приказ покинуть дом и фактическая потеря владения могут различаться, например после отступления.
    const source = roomInfo.territoriesState.find(item => Number(item.id) === Number(battle.fromTerrID));
    const abandonedTerritory = Boolean(battle.abandonTerritory && source && Number(source.owner) !== Number(battle.attackerID));
    // Для личного задания берём собственный отряд игрока, даже когда он сражался вместе с союзником.
    for (const playerID of playerIDs) {
        const participant = attackerParticipants.find(item => Number(item.playerID) === Number(playerID));
        const isAttacker = Boolean(participant);
        const playerBandits = isAttacker ? Number(participant.bandits) || 0 : Number(battle.initialDefender?.bandits) || 0;
        // У защиты все потери общие. У совместной атаки ищем долю конкретного игрока. Полное число берём только при
        // одиночном нападении.
        const playerBanditsLost = (completed.rounds ?? []).reduce((sum, round) => {
            if (!isAttacker) return sum + (Number(round.defenderLosses?.bandits) || 0);
            const individual = round.attackerLosses?.byPlayer?.find(item => Number(item.playerID) === Number(playerID));
            // Прибавляем к сумме личные потери участника. В одиночной атаке можно взять общие потери нападающего.
            return sum + (Number(individual?.bandits) || (!battle.isDoubleAttack && Number(playerID) === Number(battle.attackerID)
                ? Number(round.attackerLosses?.bandits) || 0 : 0));
        // Начинаем суммировать с нуля, поэтому при пустой истории результат тоже будет нулевым.
        }, 0);
        // Союзник мог выйти из боя один. Поэтому проверяем и общий исход, и отметку об уходе его группы.
        const retreated = isAttacker
            ? (completed.retreatingSide === "attacker" || Boolean(completed.retreatedParticipants?.map(Number).includes(Number(playerID)))
                || Boolean(completed.finalAttacker?.participants?.find(item => Number(item.playerID) === Number(playerID))?.retreated))
            : completed.retreatingSide === "defender";
        // Исход и прежний владелец зависят от того, чьё задание проверяем. Для защитника это своя земля, для
        // нападающего чужая.
        const success = isAttacker ? attackerWon : defenderWon;
        const captureCredit = isAttacker && attackerWon;
        const recaptured = captureCredit && attackerRecaptured;
        const targetOwner = policeTarget ? "police" : freeTarget ? "other"
            : Number(playerID) === oldOwner ? "self" : "opponent";
        // Указываем фазу, роль, тип цели и численность сторон, чтобы правила задания отличали похожие бои.
        const facts = { phase: "attack", playerID, side: isAttacker ? "attacker" : "defender", success,
            player: targetWasPlayer, ...(policeTarget ? { policeTarget: true } : {}),
            ...(freeTarget ? { freeTarget: true } : {}),
            captureCredit,
            territory: Number(battle.toTerrID) % 10, targetOwner,
            // Для нападающего исходная численность противника равна числу бандитов защиты до первого броска.
            enemyBandits: isAttacker ? Number(battle.initialDefender?.bandits) || 0
                : attackerParticipants.reduce((sum, item) => sum + (Number(item.bandits) || 0), 0),
            // Нападающему засчитываем его личный результат, защитнику все потери атакующей стороны.
            enemyBanditsLost: isAttacker ? Number(attackerKillsByPlayer.get(Number(playerID))) || 0 : allAttackerBanditsLost,
            // Передаём личные потери, отступление и перемены во владениях. Правила задания решат, какие из этих событий
            // засчитать.
            playerBandits, playerBanditsLost,
            // Если захват засчитан, отмечаем разрушение чужой монополии или получение своей. Иначе оставляем отметку none.
            monopoly: !captureCredit ? "none" : oldOwnerHadMonopoly ? "breakOpponent" : ownerAfterCaptureHasMonopoly ? "gain" : "none",
            recapturedTerritory: recaptured, retreated, leftTerritory: retreated || abandonedTerritory,
            abandonedTerritory: isAttacker && abandonedTerritory,
            // Только союзнику, который принял чужое приглашение к атаке, добавляем факт согласия для квеста.
            ...(battle.isDoubleAttack && isAttacker && Number(playerID) !== Number(battle.attackerID) ? { doubleAttack: "accept" } : {}) };
        await sendQuestEvidence(roomInfo, facts);
    }
}

// После выбора убежища проверяет место, перемещает босса и продолжает завершение боя. Ответ о бое отправляет
// участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_chooseBossRetreat(socket, request) {
    // У двух раненых боссов одной комнаты разные хозяева. Выбор ищем по автору команды.
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    // Разрешаем выбрать только убежище из списка именно этого босса. Ответ из закрытого окна больше не действует.
    const pending = battle?.pendingBossRetreat?.find(item => numericId(item.playerID) === playerId);
    if (!battle || battle.status !== "await_boss_retreat" || !pending
        || !pending.options.includes(numericId(request.territoryID))) {
        return sendError(playerId, "battleBadBossRetreat", "Выберите доступную территорию для Босса.");
    }
    // Переносим фигуру и снимаем вопрос только с её владельца. Другие раненые боссы могут ещё ждать выбора.
    const player = getPlayer(roomInfo, playerId);
    player.boss.pos = numericId(request.territoryID);
    battle.pendingBossRetreat = battle.pendingBossRetreat.filter(item => numericId(item.playerID) !== playerId);
    // После ответа последнего игрока можно закрыть бой и разрешить следующее действие.
    if (!battle.pendingBossRetreat.length) {
        battle.status = "complete";
        await saveActiveBattle(roomInfo, null);
    }
    // Остальные увидят новое место босса. Фаза продолжится только после последнего такого решения и при
    // отсутствии победителя.
    await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    await broadcastBattle(roomInfo, battle, battle.status === "complete" ? "battleComplete" : "bossRetreatChoices");
    if (battle.status === "complete" && !roomInfo.gameState.gloryWinner) await advanceRoomPhase(roomInfo, "attack");
}

// Когда организатор решает, делиться ли славой, проверяет право выбора и рассылает итог награждения. Ответ о
// бое отправляет участникам. Отдельных данных вызывающему коду не передаёт.
export async function client_chooseDoubleAttackGlory(socket, request = {}) {
    // Находим комнату и реального автора ответа, чтобы право распределения награды нельзя было передать в
    // сообщении.
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    // Славой распоряжается организатор. Номер боя защищает от ответа на предложение прошлого сражения.
    const pending = roomInfo?.gameState?.pendingDoubleAttackGlory;
    if (!roomInfo || !pending || Number(pending.organizerID) !== playerID
        || String(pending.battleID) !== String(request.battleID)) {
        return sendError(playerID, "doubleAttackGloryUnavailable", "Выбор славы для этой атаки уже недоступен.");
    }
    // Для передачи очка должны существовать обе записи. Иначе можно было бы списать славу без получателя.
    const organizer = getPlayer(roomInfo, playerID);
    const helper = getPlayer(roomInfo, pending.helperID);
    if (!organizer || !helper) return sendError(playerID, "doubleAttackGloryUnavailable", "Игрок атаки не найден.");
    // При согласии переносим ровно одно очко. Общая сумма не растёт, а баланс организатора не может стать
    // отрицательным.
    const share = Boolean(request.share);
    if (share) {
        if ((Number(organizer.gloryPoints) || 0) < 1) return sendError(playerID, "doubleAttackGloryUnavailable", "Невозможно передать очко славы.");
        organizer.gloryPoints = (Number(organizer.gloryPoints) || 0) - 1;
        helper.gloryPoints = (Number(helper.gloryPoints) || 0) + 1;
    }
    // При отказе вопрос тоже закрыт. Повторный ответ не должен передать очко ещё раз.
    delete roomInfo.gameState.pendingDoubleAttackGlory;
    // Сохраняем и новые очки, и закрытие вопроса. Пока обе записи не подтверждены, сообщать об успехе рано.
    const savedPlayers = await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    const savedGameState = await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState);
    if (!savedPlayers || !savedGameState) {
        sendError(playerID, "doubleAttackGlorySaveFailed", "Не удалось сохранить решение о славе.");
        return;
    }
    // Передаём конечные значения, чтобы все экраны показали одинаковую славу даже после повторной доставки.
    await sendALL_roomUPD("gloryShare", {
        roomID: roomInfo.id, battleID: pending.battleID, share,
        organizerID: playerID, helperID: Number(helper.id),
        organizerGlory: Number(organizer.gloryPoints) || 0,
        helperGlory: Number(helper.gloryPoints) || 0
    });
}

