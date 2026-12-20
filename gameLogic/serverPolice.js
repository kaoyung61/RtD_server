// Напряжение полиции, рейды и освобождение заключённых. Номер владельца −1 означает участок, −2 департамент, 0
// свободную территорию.
// Подключаем данные в памяти сервера из ./serverMemory.js.
import { mapsDB, roomsDB } from "../serverMemory.js";
// Для облавы нужна карта, а после появления нового участка полиции нужно проверить условие поражения.
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { checkPoliceDefeatAfterAddition, policeFacilityCount } from "./glory.js";
import { logRoom } from "../roomLogger.js";

// Перед поиском игрока или территории возвращает номер в виде числа.
const id = value => Number(value);

// После рейда сравнивает запись с её копией и возвращает изменённые поля или null.
function changedRecord(before, after) {
    // После облавы у игрока могут исчезнуть целые поля. Клиенту отдельно сообщаем, что заменить и что убрать.
    const changes = {};
    // unset — имена полей, которые нужно удалить.
    const unset = [];
    // Сравниваем старые и новые свойства. Личный номер уже указывает на нужную запись и сам не меняется.
    for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
        if (key === "id") continue;
        if (!Object.hasOwn(after ?? {}, key)) unset.push(key);
        else if (JSON.stringify(before?.[key]) !== JSON.stringify(after[key])) changes[key] = after[key];
    }
    // Не рассылаем повторно записи игроков и территорий, которых облава не коснулась.
    return Object.keys(changes).length || unset.length ? { id: after.id, changes, unset } : null;
}

// Перед выбором района рейда ищет карту по имени или номеру, затем по упрощённому имени. Возвращает карту либо
// null.
function mapForRoom(roomInfo) {
    // Для сопоставления карты возвращает имя без служебной части названия.
    const normalize = value => String(value).replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    // Варианты названия карты должны вести к одной схеме районов.
    return [...mapsDB.values()].find(map => map.name === String(roomInfo.map) || String(map.id) === String(roomInfo.map))
        ?? [...mapsDB.values()].find(map => normalize(map.name) === normalize(roomInfo.map))
        ?? null;
}

// Перед жеребьёвкой возвращает сгруппированные по районам списки номеров территорий.
function territoryGroups(map) {
    // Районы берём со схемы карты. Если список пуст, пытаемся восстановить его по записям территорий.
    let entries = [...(map?.territories ?? map?.territory ?? [])];
    if (!entries.length) {
        const roomTerritories = [...roomsDB.values()].find(room => room.map === map?.name)?.territoriesState ?? [];
        entries.push(...roomTerritories.map(({ id: territoryId, region }) => ({ id: territoryId, region })));
    }
    // В каждом районе собираем номера его участков. Сначала полиция выберет район, затем цель внутри него.
    const regions = new Map();
    for (const territory of entries) {
        const region = Number(territory.region);
        // Участок без числового номера района нельзя однозначно связать с результатом броска.
        if (!Number.isFinite(region)) continue;
        if (!regions.has(region)) regions.set(region, []);
        regions.get(region).push(id(territory.id));
    }
    // Стабильный порядок районов нужен, чтобы один результат кубика указывал на одно и то же место.
    return [...regions.entries()]
        .sort(([regionA], [regionB]) => regionA - regionB)
        .map(([, ids]) => ids.sort((a, b) => a - b));
}

// В начале баланса проверяет сроки ареста, освобождает доступные фигуры и возвращает события и оставшиеся
// варианты размещения.
export function releaseDuePrisoners(roomInfo, playerID) {
    // Текущий круг и число законченных ходов позволяют проверить сроки арестов из старых и новых партий.
    const activePlayerID = id(playerID);
    const currentTurn = Number(roomInfo.gameState.turnNumber ?? 1);
    // completedPlayerTurns — общее число уже завершённых личных ходов.
    const completedPlayerTurns = Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0);
    // Длина ожидания зависит от состава партии. Карта понадобится для поиска места возвращения.
    const activePlayersCount = (roomInfo.playersState ?? []).filter(player => !player.eliminated).length;
    const territories = roomInfo.territoriesState;
    const map = mapForRoom(roomInfo);
    // В pending будем собирать случаи, когда освобождённым ещё нужно выбрать место на карте.
    const pending = [];
    // Одна облава могла затронуть нескольких игроков. Отдельно проверяем заключённых каждого владельца.
    const releaseEvents = [];
    for (const owner of roomInfo.playersState ?? []) {
        const ownerID = id(owner.id);
        // Обычное место возврата бандитов связано с боссом. Если он сам за решёткой, разместить их пока нельзя.
        const bossTerritory = territories.find(territory => id(territory.id) === id(owner.boss?.pos)
            && id(territory.owner) === ownerID);
        const bossIsInPrison = Boolean(owner.boss?.inPrison);
        // В remaining собираем группы, которые пока нельзя окончательно убрать из списка заключённых.
        const remaining = [];
        // Новые записи содержат момент ареста. Вычитаем его из числа завершённых ходов, чтобы узнать срок в тюрьме.
        for (const batch of owner.prisoners ?? []) {
            // releaseTurn — номер хода для проверки срока ареста.
            const releaseTurn = Number(batch.releaseOnTurnNumber ?? 0);
            // prisonTurn — номер хода для проверки срока ареста.
            const prisonTurn = Number(batch.prisonPlayerTurnSerial);
            const turnsInPrison = Number.isFinite(prisonTurn) ? completedPlayerTurns - prisonTurn : null;
            // Ждём как минимум один ход на каждого участника. Для старой записи без счётчика сверяем номер круга.
            const isDue = turnsInPrison !== null
                ? turnsInPrison >= Math.max(1, activePlayersCount)
                : releaseTurn <= currentTurn;
            // Игрок, вызвавший облаву, может отличаться от владельца арестованных. От него зависит момент выхода
            // бандитов.
            const raidTriggerID = Number(batch.policeTriggerPlayerID)
                || Number(String(batch.raidID ?? "").split(":").at(-1))
                || id(batch.releaseAfterPlayerTurn);
            // Бандиты обычно выходят в ход виновника облавы. Отложенный выход можно завершить и в ход хозяина.
            const releaseBanditsNow = isDue && Number(batch.bandits) > 0 && !bossIsInPrison
                && (raidTriggerID === activePlayerID || (batch.banditsReleasePending && ownerID === activePlayerID));
            // Место босса и генералов определяет владелец, поэтому ждём именно его хода.
            const generalIds = [...(batch.generalIds ?? [])];
            const releaseOtherUnitsNow = isDue && (batch.boss || generalIds.length > 0)
                && ownerID === activePlayerID;
            // Записи с неистёкшим сроком переносим в следующий ход без изменений.
            if (!releaseBanditsNow && !releaseOtherUnitsNow) {
                remaining.push(batch);
                continue;
            }

            // В отчёт попадут только уже вернувшиеся фигуры. Ожидающие решения пока остаются в тюрьме.
            const event = { action: "released", playerID: ownerID, playerName: owner.name,
                bandits: 0, generals: 0, boss: false };
            // Если босс на карте, освободившиеся бандиты пополняют его гарнизон и сразу могут действовать.
            if (releaseBanditsNow) {
                if (bossTerritory) {
                    const count = Number(batch.bandits) || 0;
                    bossTerritory.bandits = (Number(bossTerritory.bandits) || 0) + count;
                    bossTerritory.activeBandits = (Number(bossTerritory.activeBandits) || 0) + count;
                    // Убираем их из числа заключённых, чтобы при следующем расчёте не выпустить повторно.
                    event.bandits += count;
                    batch.bandits = 0;
                    delete batch.banditsReleasePending;
                // Без места возвращения откладываем выход. Отметка разрешит повторную попытку в ход владельца.
                } else {
                    batch.banditsReleasePending = true;
                }
            }

            // В одной группе могут остаться бандиты, даже когда пора выпускать командиров.
            let retainBatch = Number(batch.bandits) > 0 || Boolean(batch.boss) || generalIds.length > 0;
            // Для освобождённого босса предлагаем земли его владельца. Сохраняем состав группы до ответа.
            if (releaseOtherUnitsNow && batch.boss && owner.boss) {
                const options = territories.filter(territory => id(territory.owner) === ownerID).map(territory => id(territory.id));
                if (options.length) {
                    pending.push({ playerID: ownerID, raidID: batch.raidID, kind: "boss", bandits: Number(batch.bandits) || 0,
                        generalIds, options });
                }
                retainBatch = true;
            // Если босса выводить не нужно, пытаемся разместить генералов по отдельности.
            } else if (releaseOtherUnitsNow) {
                // unresolvedGenerals — генералы, которым ещё не найдено место.
                const unresolvedGenerals = [];
                // generalId — номер генерала, чтобы отличить его от остальных.
                for (const generalId of generalIds) {
                    // Ищем фигуру по постоянному номеру. За время ареста места в списке могли измениться.
                    const general = (owner.generals ?? []).find(item => String(item.id) === String(generalId));
                    if (!general) continue;
                    // Первый свободный генерал может встать рядом с боссом на том же участке, если там ещё нет другого генерала.
                    const occupiedAtBoss = (owner.generals ?? []).some(item => item !== general && id(item.pos) === id(owner.boss?.pos));
                    if (!occupiedAtBoss && bossTerritory) {
                        general.pos = id(bossTerritory.id);
                        general.active = true;
                        delete general.inPrison;
                        event.generals += 1;
                        continue;
                    }
                    // Иначе ищем соседние владения, на которых есть место для командира.
                    const bossMapTerritory = map?.territories?.find(item => id(item.id) === id(owner.boss?.pos));
                    const neighbors = (bossMapTerritory?.neighbors ?? bossMapTerritory?.near ?? []).map(id);
                    const options = territories.filter(item => neighbors.includes(id(item.id)) && id(item.owner) === ownerID
                        && !(owner.generals ?? []).some(other => other !== general && id(other.pos) === id(item.id)));
                    // Сохраняем вопрос до ответа. Если нет ни одного допустимого места, игрок теряет генерала.
                    if (options.length) {
                        pending.push({ playerID: ownerID, raidID: batch.raidID, kind: "general", generalId,
                            options: options.map(item => id(item.id)) });
                        unresolvedGenerals.push(generalId);
                    } else owner.generals = owner.generals.filter(item => item !== general);
                }
                // Оставляем в группе лишь тех, кому ещё нужно выбрать место. Пустая группа больше не участвует в
                // освобождении.
                batch.generalIds = unresolvedGenerals;
                retainBatch = Number(batch.bandits) > 0 || Boolean(batch.boss) || unresolvedGenerals.length > 0;
            }
            if (event.bandits || event.generals) releaseEvents.push(event);
            if (retainBatch) remaining.push(batch);
        }
        // Возвращаем две разные части результата. О состоявшихся выходах можно сообщить сразу, а остальные требуют
        // решения игрока.
        owner.prisoners = remaining;
    }
    return { choices: pending, events: releaseEvents };
}

// В фазе полиции бросает кубики, обновляет напряжение и при необходимости проводит рейд. Рассылает изменения
// и возвращает отчёт.
export async function resolvePolicePhase(roomInfo) {
    // Запоминаем состояние до облавы. По нему определим, что изменилось и стало ли на карте больше полиции.
    const previousTerritories = new Map((roomInfo.territoriesState ?? []).map(item => [id(item.id), structuredClone(item)]));
    // previousPlayers — копия данных до изменений для сравнения.
    const previousPlayers = new Map((roomInfo.playersState ?? []).map(item => [id(item.id), structuredClone(item)]));
    // policeCountBefore — число объектов для сравнения с прежним значением.
    const policeCountBefore = policeFacilityCount(roomInfo);
    // Узнаём, чей ход вызвал проверку напряжения. Этот номер понадобится для сроков освобождения.
    const settings = roomInfo.gameSettings ?? {};
    const activeIndex = Number(roomInfo.gameState.activePlayer);
    const playerOrder = settings.playerOrder ?? [];
    const activePlayerValue = Number.isInteger(activeIndex) && activeIndex > 0
        ? Number(playerOrder[activeIndex - 1])
        : Number(roomInfo.gameState.activePlayer);
    const triggerPlayerID = Number.isFinite(activePlayerValue) ? activePlayerValue : Number(playerOrder[0]);
    // После мирного ухода нападение могло перестать учитываться. В старых ходах вместо точного счётчика есть
    // только отметка.
    const storedEscalationCount = Number(roomInfo.activeTurn?.policeEscalationAttackCount);
    const attackOccurred = Number.isFinite(storedEscalationCount)
        ? storedEscalationCount > 0
        : Boolean(roomInfo.activeTurn?.attackOccurred);
    // Штурм полиции даёт второй кубик. Уровень до броска нужен для сравнения с порогом облавы.
    const policeAttackOccurred = Boolean(roomInfo.activeTurn?.policeAttackOccurred);
    const levelBefore = Math.max(0, Number(roomInfo.gameState.policeLevel) || 0);
    // raidThreshold — напряжение, при котором начнётся рейд.
    const raidThreshold = Math.max(1, Number(settings.policeRaid) || 5);
    // В dice сохраняем два броска при атаке на полицию, иначе один. Результат каждого от 1 до 6.
    const dice = policeAttackOccurred
        ? [Math.floor(Math.random() * 6) + 1, Math.floor(Math.random() * 6) + 1]
        : [Math.floor(Math.random() * 6) + 1];
    // В мирный ход только единица на первом кубике может снизить напряжение. При нападении важна шестёрка на
    // любом кубике.
    const die = dice[0];
    // В levelChange запишем, на сколько сдвинется напряжение. Правило зависит от того, было ли нападение.
    const levelChange = attackOccurred
        // При нападении любая шестёрка даёт рост на два, остальные результаты дают рост на один.
        ? (dice.includes(6) ? 2 : 1)
        // В мирный ход единица снижает положительное напряжение на один, остальные броски ничего не меняют.
        : (die === 1 && levelBefore > 0 ? -1 : 0);
    // В level складываем прежний уровень и изменение. Напряжение не бывает ниже нуля.
    let level = Math.max(0, levelBefore + levelChange);
    // Рейд начинается, как только уровень достиг порога или превысил его.
    const raidTriggered = level >= raidThreshold;
    // После срабатывания рейда начинаем накапливать напряжение заново с нуля.
    if (raidTriggered) level = 0;
    // Новое напряжение сохраняется между ходами, в отличие от сведений об отдельных атаках.
    roomInfo.gameState.policeLevel = level;
    delete roomInfo.gameState.policeCycle;
    delete roomInfo.gameState.pendingPoliceRaids;
    delete roomInfo.gameState.policePhaseRound;
    // Обнуляем следы уже учтённых нападений. Иначе следующему игроку пришлось бы отвечать за предыдущего.
    roomInfo.activeTurn ??= {};
    roomInfo.activeTurn.attackOccurred = false;
    roomInfo.activeTurn.policeEscalationAttackCount = 0;
    roomInfo.activeTurn.policeAttackOccurred = false;

    // Для окна отчёта сохраняем кубики, величину изменения и итоговый уровень. Экран не бросает их заново.
    const tension = {
        id: `${roomInfo.id}:${Number(roomInfo.gameState.turnNumber) || 1}:${triggerPlayerID}`,
        attacked: attackOccurred,
        policeAttacked: policeAttackOccurred,
        die,
        dice,
        levelChange,
        levelBefore,
        level,
        raidTriggered,
        raidThreshold
    };
    // Даже если облава не началась, в журнале должно быть видно, почему на карте нет арестов.
    const report = [];
    let raidLog = { status: "not_triggered" };
    const territories = roomInfo.territoriesState;
    // При достижении порога сначала определяем район и место облавы.
    if (raidTriggered) {
        // groups — группы территорий для жеребьёвки.
        const groups = territoryGroups(mapForRoom(roomInfo));
        // districtRoll — номер случайного района от единицы до числа районов. Ноль означает, что выбирать не из чего.
        const districtRoll = groups.length ? Math.floor(Math.random() * groups.length) + 1 : 0;
        // Бросок начинается с единицы, а список с нуля. Из номера района вычитаем один.
        const selectedRegion = groups[districtRoll - 1];
        // territoryRoll — случайный номер внутри уже выбранного района. Ноль оставляем для пустого списка.
        const territoryRoll = selectedRegion?.length ? Math.floor(Math.random() * selectedRegion.length) + 1 : 0;
        // Связываем аресты с этим броском. Если на карте нет подходящей группы, сообщаем об этом без смены владельца.
        const raidID = tension.id;
        if (!groups.length || !territoryRoll) {
            report.push({ raidID, districtRoll, territoryRoll, error: "invalidMap" });
            // Записываем в журнал неудачный выбор места рейда из-за данных карты.
            raidLog = { status: "failed", raidID, districtRoll, territoryRoll, reason: "invalidMap" };
        } else {
            // Из номера второго броска вычитаем один и получаем позицию территории в списке района.
            const territoryID = selectedRegion[territoryRoll - 1];
            // Сверяем результат выбора с реальной партией. Участка со схемы может не оказаться в текущем состоянии.
            const raidedTerritory = territories.find(t => id(t.id) === territoryID);
            if (!raidedTerritory) {
                report.push({ raidID, districtRoll, territoryRoll, territoryID, error: "territoryMissingFromRoom" });
                // В журнале сохраняем выпавшие номера и причину, по которой не нашли выбранную территорию комнаты.
                raidLog = { status: "failed", raidID, districtRoll, territoryRoll, territoryID,
                    reason: "territoryMissingFromRoom" };
            } else {
            // Для отчёта нужны прежний хозяин, район и отдельные числа задержанных по каждому виду фигур.
            const regionId = raidedTerritory?.region;
            const ownerBefore = Number(raidedTerritory.owner);
            // seizedBandits — число арестованных фигур данного вида.
            let seizedBandits = 0;
            // seizedGenerals — число арестованных фигур данного вида.
            let seizedGenerals = 0;
            // seizedBosses — число арестованных фигур данного вида.
            let seizedBosses = 0;
            // У одного игрока могут забрать сразу несколько фигур. В списке пострадавших он нужен только один раз.
            const affectedPlayers = new Set();
            // prisonEvents — аресты и освобождения для уведомления игроков.
            const prisonEvents = [];
            // Бандиты принадлежат хозяину участка, командиров ищем по их фактической позиции.
            for (const player of roomInfo.playersState) {
                const playerId = id(player.id);
                const ownsTerritory = id(raidedTerritory?.owner) === playerId;
                const bandits = ownsTerritory ? Math.max(0, Number(raidedTerritory.bandits) || 0) : 0;
                const bossInTerritory = id(player.boss?.pos) === territoryID;
                // jailedGenerals — генералы, которых нужно учесть в тюрьме.
                const jailedGenerals = (player.generals ?? []).filter(general => id(general.pos) === territoryID);
                // Не создаём запись об аресте для игрока, чьих фигур здесь не было.
                if (!bandits && !bossInTerritory && !jailedGenerals.length) continue;

                // Игроку важно увидеть собственные потери, даже если на том же участке задержали и чужих командиров.
                affectedPlayers.add(playerId);
                prisonEvents.push({ action: "jailed", playerID: playerId, playerName: player.name,
                    bandits, generals: jailedGenerals.length, boss: bossInTerritory });
                seizedBandits += bandits;
                seizedGenerals += jailedGenerals.length;
                if (bossInTerritory) seizedBosses += 1;
                // Храним, чей ход привёл к аресту, чтобы позже определить срок освобождения.
                const triggerIndex = playerOrder.findIndex(playerID => id(playerID) === triggerPlayerID);
                // Обычная отметка выхода приходится на следующий круг, поэтому прибавляем один к номеру текущего.
                const releaseOnTurnNumber = Number(roomInfo.gameState.turnNumber ?? 1) + 1;
                player.prisoners ??= [];
                // Постоянный номер позволит вернуть того же генерала, даже если другие выбыли или были наняты.
                const generalIds = jailedGenerals.map(general => {
                    // Если у генерала ещё нет номера, собираем его из номера игрока, круга и позиции генерала в списке. По этому
                    // номеру узнаем его при освобождении.
                    general.id ??= `${playerId}:general:${Number(roomInfo.gameState.turnNumber ?? 1)}:${(player.generals ?? []).indexOf(general)}`;
                    return general.id;
                });
                // Записываем одной группой людей из одной облавы. У них общий срок и общее место ареста.
                player.prisoners.push({
                    raidID,
                    capturedTerritoryID: territoryID,
                    bandits,
                    generalIds,
                    boss: bossInTerritory,
                    policeTriggerPlayerID: triggerPlayerID,
                    releaseAfterPlayerTurn: triggerPlayerID,
                    releaseOnTurnNumber,
                    prisonPlayerTurnSerial: Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0)
                });
                // У арестованного босса стираем позицию и запрещаем действия до освобождения, сохранив прочие данные.
                if (bossInTerritory && player.boss) player.boss = { ...player.boss, pos: null, active: false, inPrison: true };
                // У каждого арестованного генерала убираем место на карте, запрещаем действие и отмечаем тюрьму. Значение не
                // возвращаем.
                jailedGenerals.forEach(general => { general.pos = null; general.active = false; general.inPrison = true; });
            }
            // После задержания людей прежний гарнизон больше не защищает участок.
            if (raidedTerritory && (seizedBandits || seizedGenerals || seizedBosses)) {
                raidedTerritory.owner = 0;
                raidedTerritory.bandits = 0;
                raidedTerritory.activeBandits = 0;
            }
            // Новый полицейский участок появляется только на земле без полиции. Повторный рейд не превращает департамент
            // в обычный участок.
            if (raidedTerritory && id(raidedTerritory.owner) !== -1 && id(raidedTerritory.owner) !== -2) {
                // Меняем владельца на −1. В данных игры так обозначен полицейский участок.
                raidedTerritory.owner = -1;
                // Численность новой охраны определяют правила комнаты.
                const configuredPoliceBandits = Number(settings.policeBandits);
                // policeBandits — размер гарнизона полицейского участка.
                const policeBandits = Number.isFinite(configuredPoliceBandits)
                    ? Math.max(0, configuredPoliceBandits) : 15;
                raidedTerritory.bandits = policeBandits;
                raidedTerritory.activeBandits = policeBandits;
            }
            // В отчёте сохраняем связь между бросками, выбранной землёй и арестованными фигурами.
            report.push({ raidID, districtRoll, territoryRoll, territoryID, region: regionId,
                level: raidThreshold, seizedBandits, seizedGenerals, seizedBosses, affectedPlayers: affectedPlayers.size,
                prisonEvents });
            // Для журнала сохраняем исход рейда, выбранное место и сведения о смене владельца и задержанных.
            raidLog = { status: "executed", raidID, districtRoll, territoryRoll, territoryID, region: regionId,
                ownerBefore, ownerAfter: Number(raidedTerritory.owner), seizedBandits, seizedGenerals,
                seizedBosses, affectedPlayers: [...affectedPlayers],
                prisonEvents: prisonEvents.map(({ playerID, bandits, generals, boss }) => ({ playerID, bandits, generals, boss })) };
            }
        }
    }
    // Изменения уже доступны в памяти комнаты. Проверяем, достигнуто ли условие поражения от полиции.
    const saved = { memory: true, scheduled: true };
    try {
        await checkPoliceDefeatAfterAddition(roomInfo, policeCountBefore);
    } catch (error) {
        logRoom(roomInfo.id, "POLICE_OVERRUN_CHECK_FAILED", { error: error?.message ?? String(error) });
    }
    logRoom(roomInfo.id, "POLICE_PHASE_RESOLVED", {
        turn: Number(roomInfo.gameState.turnNumber) || 1, triggerPlayerID: triggerPlayerID || null,
        attacked: attackOccurred, policeAttacked: policeAttackOccurred,
        levelBefore: tension.levelBefore, dice, levelChange, levelAfter: roomInfo.gameState.policeLevel,
        raidThreshold, raidTriggered, raid: raidLog, saved
    });
    // Вместе с итогом броска отправляем изменения карты и игроков, чтобы отчёт соответствовал новым гарнизонам.
    await sendALL_roomUPD("police", {
        roomID: roomInfo.id, policeLevel: roomInfo.gameState.policeLevel,
        policeTension: tension,
        raidReport: report.find(event => event.territoryID !== undefined || event.error) ?? null,
        territories: territories.map(item => changedRecord(previousTerritories.get(id(item.id)), item)).filter(Boolean),
        players: roomInfo.playersState.map(item => changedRecord(previousPlayers.get(id(item.id)), item)).filter(Boolean),
        gameResult: roomInfo.gameState.gameResult ?? null,
        gloryWinner: roomInfo.gameState.gloryWinner ?? null
    });
    // Возвращаем сведения об облаве вызывающей части игры.
    return report;
}

