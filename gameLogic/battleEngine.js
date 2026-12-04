function baseDiceForBandits(count) {
    if (count <= 0) return 0;
    if (count <= 5) return 1;
    if (count <= 10) return 2;
    if (count <= 20) return 3;
    return 4;
}

function diceFor(side) {
    const bossCount = side.bossCount ?? Number(Boolean(side.boss));
    return Math.min(5, baseDiceForBandits(side.bandits) + bossCount + side.generals.length);
}

function rollDice(count) {
    return Array.from({ length: count }, () => Math.floor(Math.random() * 6) + 1)
        .sort((a, b) => b - a);
}

function livingUnits(side) {
    return side.bandits + side.generals.length + (side.boss ? 1 : 0);
}

function applyHits(side, hits) {
    const losses = { bandits: 0, generals: [], boss: false, bossKilled: false };
    for (let i = 0; i < hits; i += 1) {
        if (side.bandits > 0) {
            side.bandits -= 1;
            losses.bandits += 1;
        } else if (side.generals.length > 0) {
            losses.generals.push(side.generals.shift());
        } else if (side.boss && !side.bossWounded) {
            side.bossLife = Math.max(0, side.bossLife - 1);
            side.boss = false;
            side.bossWounded = true;
            losses.boss = true;
            losses.bossKilled = side.bossLife === 0;
        }
    }
    return losses;
}

export function rollBattleRound(battle) {
    const attacker = structuredClone(battle.attacker);
    const defender = structuredClone(battle.defender);
    const attackerRollerID = battle.isDoubleAttack ? Number(battle.nextAttackerRollerID) : Number(battle.attackerID);
    const attackerRolls = rollDice(diceFor(attacker));
    const defenderRolls = rollDice(diceFor(defender));
    let attackerHits = 0;
    let defenderHits = 0;

    for (let i = 0; i < Math.min(attackerRolls.length, defenderRolls.length); i += 1) {
        if (attackerRolls[i] > defenderRolls[i]) defenderHits += 1;
        else if (attackerRolls[i] < defenderRolls[i]) attackerHits += 1;
        // Equal pairs are ignored, as specified in Rules.docx.
    }

    let attackerLosses;
    if (battle.isDoubleAttack && attacker.participants?.length) {
        const participants = attacker.participants;
        const live = participants.filter(item => !item.retreated && (item.bandits + item.generals.length + Number(item.boss)) > 0);
        const roller = live.find(item => Number(item.playerID) === attackerRollerID) ?? live[0];
        const others = live.filter(item => item !== roller);
        const playerLosses = [];
        let remainingHits = attackerHits;
        const applyBandits = participant => {
            const lost = Math.min(participant.bandits, remainingHits);
            participant.bandits -= lost;
            remainingHits -= lost;
            if (lost) playerLosses.push({ playerID: participant.playerID, bandits: lost, generals: [], boss: false, bossKilled: false });
        };
        if (roller) applyBandits(roller);
        for (const participant of others) applyBandits(participant);
        // Leaders are lost only after all participating bandits, following the normal combat rule.
        for (const participant of [...(roller ? [roller] : []), ...others]) {
            while (remainingHits > 0 && participant.generals.length) {
                const general = participant.generals.shift(); remainingHits -= 1;
                let loss = playerLosses.find(item => item.playerID === participant.playerID);
                if (!loss) playerLosses.push(loss = { playerID: participant.playerID, bandits: 0, generals: [], boss: false, bossKilled: false });
                loss.generals.push(general);
            }
        }
        for (const participant of [...(roller ? [roller] : []), ...others]) {
            if (remainingHits <= 0) break;
            if (participant.boss && !participant.bossWounded) {
                participant.bossLife = Math.max(0, participant.bossLife - 1);
                participant.boss = false; participant.bossWounded = true; remainingHits -= 1;
                let loss = playerLosses.find(item => item.playerID === participant.playerID);
                if (!loss) playerLosses.push(loss = { playerID: participant.playerID, bandits: 0, generals: [], boss: false, bossKilled: false });
                loss.boss = true; loss.bossKilled = participant.bossLife === 0;
            }
        }
        attackerLosses = { bandits: playerLosses.reduce((n, loss) => n + loss.bandits, 0), generals: playerLosses.flatMap(loss => loss.generals), boss: playerLosses.some(loss => loss.boss), bossKilled: playerLosses.some(loss => loss.bossKilled), byPlayer: playerLosses };
        attacker.participants = participants;
        const activeParticipants = participants.filter(item => !item.retreated);
        attacker.bandits = activeParticipants.reduce((sum, item) => sum + item.bandits, 0);
        attacker.generals = activeParticipants.flatMap(item => item.generals);
        attacker.bossCount = activeParticipants.filter(item => item.boss && !item.bossWounded).length;
        attacker.boss = attacker.bossCount > 0;
        attacker.bossWounded = activeParticipants.some(item => item.bossWounded);
    } else attackerLosses = applyHits(attacker, attackerHits);
    const defenderLosses = applyHits(defender, defenderHits);
    const round = {
        roundNumber: battle.rounds.length + 1,
        attackerRolls,
        defenderRolls,
        attackerLosses,
        attackerRollerID,
        defenderLosses,
        attackerAfter: structuredClone(attacker),
        defenderAfter: structuredClone(defender)
    };

    const attackerUnits = battle.isDoubleAttack
        ? attacker.participants.filter(item => !item.retreated).reduce((sum, item) => sum + item.bandits + item.generals.length + Number(item.boss), 0)
        : livingUnits(attacker);
    const defenderUnits = livingUnits(defender);
    const winner = attackerUnits && !defenderUnits ? "attacker"
        : defenderUnits && !attackerUnits ? "defender"
            : !attackerUnits && !defenderUnits ? "draw"
                : round.roundNumber >= 100 ? "stalemate" : null;

    return {
        ...battle,
        attacker,
        defender,
        rounds: [...battle.rounds, round],
        currentRound: round,
        winner,
        status: winner ? "complete" : "await_rolls",
        rollReadyPlayers: [],
        nextAttackerRollerID: battle.isDoubleAttack
            ? (() => { const active = attacker.participants.filter(item => !item.retreated && item.bandits + item.generals.length + Number(item.boss) > 0); const next = active.find(item => Number(item.playerID) !== attackerRollerID); return Number(next?.playerID ?? active[0]?.playerID ?? battle.nextAttackerRollerID); })()
            : battle.nextAttackerRollerID,
        rollInProgress: false
    };
}

export function countUnits(side) {
    return livingUnits(side);
}
