// Считаем только фактические потери защиты. Смертельное ранение босса — одно попадание.
export function attackerDamage(battle) {
    const ids = battle.isDoubleAttack
        ? battle.coAttackerIDs ?? battle.attacker.participants.map(item => item.playerID)
        : [battle.attackerID];
    const scores = new Map(ids.map(id => [Number(id), { playerID: Number(id), bandits: 0, generals: 0, bosses: 0, total: 0 }]));
    for (const round of battle.rounds ?? []) {
        const score = scores.get(Number(battle.isDoubleAttack ? round.attackerRollerID : battle.attackerID));
        const loss = round.defenderLosses;
        if (!score || !loss) continue;
        score.bandits += Number(loss.bandits) || 0;
        score.generals += loss.generals?.length ?? 0;
        score.bosses += Number(Boolean(loss.boss));
        score.total = score.bandits + score.generals + score.bosses;
    }
    return [...scores.values()];
}

// Один раунд боя. Вход — отряды до броска, выход — их новое состояние и запись раунда. Изменения самой карты
// выполняет serverBattle.js.
// Перед броском определяет число кубиков только за бандитов. Возвращает от нуля до четырёх.
function baseDiceForBandits(count) {
    // За бандитов полагается от нуля до четырёх кубиков. Следующие пороги дают дополнительный кубик.
    if (count <= 0) return 0;
    // Для группы от одного до пяти бандитов полагается один кубик.
    if (count <= 5) return 1;
    // До этой строки дошли отряды от шести бандитов. До десяти включительно даём два кубика.
    if (count <= 10) return 2;
    // От одиннадцати до двадцати бандитов дают три кубика.
    if (count <= 20) return 3;
    // Более двадцати бандитов дают четыре кубика, сколько бы их ни осталось.
    return 4;
}

// Перед раундом добавляет кубики боссов и генералов к кубикам бандитов. Возвращает максимум пять кубиков на
// сторону.
function diceFor(side) {
    // Боссы и генералы усиливают отряд сверх бандитов, но даже у общей армии максимум пять кубиков.
    const bossCount = side.bossCount ?? Number(Boolean(side.boss));
    // За каждого генерала и босса добавляем по кубику. Например, 12 бандитов и два командира дают 3 + 2 = 5. Выше
    // пяти не поднимаемся.
    return Math.min(5, baseDiceForBandits(side.bandits) + bossCount + side.generals.length);
}

// Для броска возвращает случайные числа от 1 до 6 в порядке от большего к меньшему. Так сильнейшие кубики
// сравнятся первыми.
function rollDice(count) {
    // Сильнейшие броски сторон сравниваются первыми, поэтому после броска упорядочиваем кубики от старшего к
    // младшему.
    return Array.from({ length: count }, () => Math.floor(Math.random() * 6) + 1)
        // При сравнении пары функция возвращает второе число минус первое. Так большие значения оказываются в начале
        // списка.
        .sort((a, b) => b - a);
}

// После потерь возвращает число оставшихся бойцов одной стороны, считая каждого командира за одного.
function livingUnits(side) {
    // Бой можно продолжать, пока у стороны есть хоть одна боеспособная фигура. Раненый босс уже выведен из
    // состава.
    return side.bandits + side.generals.length + (side.boss ? 1 : 0);
}

// При попаданиях меняет отряд на месте. Сначала убирает бандитов, потом генералов, затем ранит босса. Возвращает
// перечень потерь.
function applyHits(side, hits) {
    // По мере попаданий собираем потери раунда для итогового окна.
    const losses = { bandits: 0, generals: [], boss: false, bossKilled: false };
    // Счётчик i начинается с нуля. На каждом шаге разбираем ровно одно попадание.
    for (let i = 0; i < hits; i += 1) {
        // Каждый удар сначала принимает бандит. До генералов очередь доходит, только когда прикрытия больше нет.
        if (side.bandits > 0) {
            // Убираем одного бандита из оставшихся в отряде.
            side.bandits -= 1;
            // Это же выбытие учитываем в отчёте о потерях.
            losses.bandits += 1;
        } else if (side.generals.length > 0) {
            // Забираем первого генерала из отряда и записываем его в потери.
            losses.generals.push(side.generals.shift());
        // Босса можно ранить, когда ему больше некем прикрыться. Раненый повторно под тот же удар не попадает.
        } else if (side.boss && !side.bossWounded) {
            // Снимаем одну жизнь босса, но оставляем как минимум ноль.
            side.bossLife = Math.max(0, side.bossLife - 1);
            // В этом бою раненый босс больше не участвует.
            side.boss = false;
            // Запоминаем ранение, чтобы не списать ещё жизнь тем же способом.
            side.bossWounded = true;
            // Отметка о попадании нужна для показа потери и расчёта славы соперника.
            losses.boss = true;
            // Ноль оставшихся жизней означает гибель, в остальных случаях это ранение.
            losses.bossKilled = side.bossLife === 0;
        }
    }
    // По этой сводке можно показать потери, даже когда состав стороны уже изменён.
    return losses;
}

// Когда стороны готовы, бросает кубики, сравнивает пары и раздаёт потери. Возвращает новое состояние боя с
// раундом и исходом.
export function rollBattleRound(battle) {
    // В attacker копируем атакующих со всеми вложенными списками. Потери не должны изменить данные прошлого раунда.
    const attacker = structuredClone(battle.attacker);
    // Аналогично делаем независимую копию защитников в defender.
    const defender = structuredClone(battle.defender);
    // Для совместной атаки берём номер очередного бросающего союзника, иначе номер единственного нападающего.
    const attackerRollerID = battle.isDoubleAttack ? Number(battle.nextAttackerRollerID) : Number(battle.attackerID);
    // Стороны бросают независимо. Сначала определяем все попадания и только затем убираем фигуры.
    const attackerRolls = rollDice(diceFor(attacker));
    // defenderRolls — значения на кубиках защитника от большего к меньшему.
    const defenderRolls = rollDice(diceFor(defender));
    // До сравнения кубиков у обеих сторон нулевые потери от броска.
    let attackerHits = 0;
    // defenderHits — сколько попаданий получил обороняющийся отряд.
    let defenderHits = 0;

    // Сравниваем только пары. Если у одной стороны три кубика, а у другой два, третьему нет пары и он не наносит
    // урон.
    for (let i = 0; i < Math.min(attackerRolls.length, defenderRolls.length); i += 1) {
        // Если кубик атаки больше, одно попадание получает защита.
        if (attackerRolls[i] > defenderRolls[i]) defenderHits += 1;
        // Если сильнее кубик защиты, попадание получает атака. При равенстве обе стороны сохраняют бойцов.
        else if (attackerRolls[i] < defenderRolls[i]) attackerHits += 1;
        // Equal pairs are ignored, as specified in Rules.docx.
    }

    // В совместной атаке общий урон ещё нужно разделить между владельцами фигур.
    let attackerLosses;
    if (battle.isDoubleAttack && attacker.participants?.length) {
        // participants — отряды участников совместной атаки.
        const participants = attacker.participants;
        // Для каждого участника проверяем, что он не отступил и у него есть хотя бы один боец. В live оставляем только
        // прошедших проверку.
        const live = participants.filter(item => !item.retreated && (item.bandits + item.generals.length + Number(item.boss)) > 0);
        // Ищем бросающего по номеру игрока. Если он уже не в бою, потери первым примет первый оставшийся союзник.
        const roller = live.find(item => Number(item.playerID) === attackerRollerID) ?? live[0];
        // Остальные участники попадут в others. Условие отбора возвращает true для всех, кроме бросающего.
        const others = live.filter(item => item !== roller);
        // Оставшиеся попадания переходят к следующей группе, а уже понесённые потери сохраняем по владельцам.
        const playerLosses = [];
        // remainingHits — сколько попаданий ещё нужно распределить.
        let remainingHits = attackerHits;
        // При совместной атаке списывает у одного союзника только доступных бандитов. Остаток попаданий перейдёт к
        // следующему. Значение не возвращает.
        const applyBandits = participant => {
            // В lost берём меньшее из числа бандитов этого игрока и непогашенных попаданий. Например, при 5 попаданиях и 2
            // бандитах снимаем только 2.
            const lost = Math.min(participant.bandits, remainingHits);
            // Вычитаем погибших бандитов из личного отряда союзника.
            participant.bandits -= lost;
            // Уменьшаем остаток попаданий на столько же, чтобы не учесть эти потери дважды.
            remainingHits -= lost;
            // Группа без потерь не должна получить уведомление о гибели бандитов.
            if (lost) playerLosses.push({ playerID: participant.playerID, bandits: lost, generals: [], boss: false, bossKilled: false });
        };
        // Первым теряет бандитов участник, который бросал кубики.
        if (roller) applyBandits(roller);
        // Затем по очереди передаём остаток попаданий остальным союзникам.
        for (const participant of others) applyBandits(participant);
        // Leaders are lost only after all participating bandits, following the normal combat rule.
        // Сначала берём бросавшего, если он ещё есть, затем остальных. В participant по очереди попадает отряд каждого
        // союзника.
        for (const participant of [...(roller ? [roller] : []), ...others]) {
            // Переходим к генералам только после бандитов всех участников. Пока есть попадания и генералы, снимаем по
            // одному.
            while (remainingHits > 0 && participant.generals.length) {
                // Убираем первого генерала из списка его владельца и считаем одно попадание использованным.
                const general = participant.generals.shift(); remainingHits -= 1;
                // Если этот игрок уже потерял бандитов, добавляем генерала к той же записи потерь.
                let loss = playerLosses.find(item => item.playerID === participant.playerID);
                if (!loss) playerLosses.push(loss = { playerID: participant.playerID, bandits: 0, generals: [], boss: false, bossKilled: false });
                loss.generals.push(general);
            }
        }
        // Ещё раз идём в том же порядке, теперь распределяем оставшиеся попадания по боссам.
        for (const participant of [...(roller ? [roller] : []), ...others]) {
            // Когда все попадания распределены, остальные боссы остаются невредимыми.
            if (remainingHits <= 0) break;
            if (participant.boss && !participant.bossWounded) {
                // Раненый босс перестаёт сражаться. Остаток жизней определит, сможет ли он искать убежище.
                participant.bossLife = Math.max(0, participant.bossLife - 1);
                participant.boss = false; participant.bossWounded = true; remainingHits -= 1;
                // В личных потерях различаем ранение и гибель. От этого зависит награда противнику.
                let loss = playerLosses.find(item => item.playerID === participant.playerID);
                if (!loss) playerLosses.push(loss = { playerID: participant.playerID, bandits: 0, generals: [], boss: false, bossKilled: false });
                loss.boss = true; loss.bossKilled = participant.bossLife === 0;
            }
        }
        // В attackerLosses суммируем погибших бандитов, объединяем списки генералов, проверяем, был ли ранен или убит
        // хотя бы один босс, и оставляем разбивку по игрокам.
        attackerLosses = { bandits: playerLosses.reduce((n, loss) => n + loss.bandits, 0), generals: playerLosses.flatMap(loss => loss.generals), boss: playerLosses.some(loss => loss.boss), bossKilled: playerLosses.some(loss => loss.bossKilled), byPlayer: playerLosses };
        // Перед следующим раундом пересчитываем общую силу по оставшимся в бою группам.
        attacker.participants = participants;
        const activeParticipants = participants.filter(item => !item.retreated);
        attacker.bandits = activeParticipants.reduce((sum, item) => sum + item.bandits, 0);
        attacker.generals = activeParticipants.flatMap(item => item.generals);
        // В числе боеспособных боссов больше не должно быть раненых.
        attacker.bossCount = activeParticipants.filter(item => item.boss && !item.bossWounded).length;
        attacker.boss = attacker.bossCount > 0;
        attacker.bossWounded = activeParticipants.some(item => item.bossWounded);
    // У одиночной атаки и защиты по одной группе. Разделять потери между союзниками не требуется.
    } else attackerLosses = applyHits(attacker, attackerHits);
    const defenderLosses = applyHits(defender, defenderHits);
    // Сохраняем броски вместе с последствиями. При отступлении можно будет восстановить состав на конец этого
    // раунда.
    const round = {
        // Уже сыгранные раунды находятся в списке. Следующий номер на один больше его длины.
        roundNumber: battle.rounds.length + 1,
        attackerRolls,
        defenderRolls,
        attackerLosses,
        attackerRollerID,
        defenderLosses,
        attackerAfter: structuredClone(attacker),
        defenderAfter: structuredClone(defender)
    };

    // В attackerUnits посчитаем оставшихся нападающих. Для общего войска нужен отдельный подсчёт по участникам.
    const attackerUnits = battle.isDoubleAttack
        // Оставляем только тех, кто не отступил. Для каждого отряда возвращаем прежнюю сумму плюс число бандитов,
        // генералов и единицу за босса, если он в строю.
        ? attacker.participants.filter(item => !item.retreated).reduce((sum, item) => sum + item.bandits + item.generals.length + Number(item.boss), 0)
        // При обычной атаке считаем единственный отряд.
        : livingUnits(attacker);
    // Наличие выживших с обеих сторон определяет, будет ли ещё один бросок.
    const defenderUnits = livingUnits(defender);
    // В winner записываем исход. Если у нападающих есть бойцы, а у защиты нет, победила атака.
    const winner = attackerUnits && !defenderUnits ? "attacker"
        // Если остались только защитники, победила защита.
        : defenderUnits && !attackerUnits ? "defender"
            // Если бойцов нет с обеих сторон, фиксируем ничью.
            : !attackerUnits && !defenderUnits ? "draw"
                // Если обе стороны уцелели, после сотого раунда объявляем тупик. До этого null означает, что нужен ещё раунд.
                : round.roundNumber >= 100 ? "stalemate" : null;

    // Обновлённый бой и запись раунда возвращаются вместе, чтобы история не расходилась с новым составом.
    return {
        ...battle,
        attacker,
        defender,
        rounds: [...battle.rounds, round],
        currentRound: round,
        winner,
        // Любой определённый исход завершает бой. Пока его нет, ждём новые броски.
        status: winner ? "complete" : "await_rolls",
        // На следующий раунд подтверждения готовности придётся собрать заново.
        rollReadyPlayers: [],
        // В nextAttackerRollerID запишем, кто будет бросать за нападение в следующем раунде.
        nextAttackerRollerID: battle.isDoubleAttack
            // При совместной атаке сразу выбираем бросающего. В active оставляем не отступивших с бойцами, в next ищем
            // первого из них, кто не бросал сейчас. Возвращаем его номер, при отсутствии замены номер первого активного, а
            // если список пуст, прежний номер.
            ? (() => { const active = attacker.participants.filter(item => !item.retreated && item.bandits + item.generals.length + Number(item.boss) > 0); const next = active.find(item => Number(item.playerID) !== attackerRollerID); return Number(next?.playerID ?? active[0]?.playerID ?? battle.nextAttackerRollerID); })()
            // При одиночной атаке сохраняем прежний порядок бросков.
            : battle.nextAttackerRollerID,
        // Раунд рассчитан. Убираем отметку идущего броска, чтобы можно было начать следующий.
        rollInProgress: false
    };
}

// Для других частей сервера возвращает число бойцов в переданном отряде.
export function countUnits(side) {
    // Для проверки продолжения боя важны все боеспособные фигуры, включая командиров.
    return livingUnits(side);
}
