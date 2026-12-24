const PRISON_SLOT_COUNT = 3;

function hasPrisoners(player) {
    return Boolean(player.boss?.inPrison || (player.generals ?? []).some(general => general.inPrison)
        || (player.prisoners ?? []).some(batch => Number(batch.bandits) > 0 || batch.boss || batch.generalIds?.length));
}

function firstArrestTurn(player) {
    return Math.min(...(player.prisoners ?? []).map(batch => {
        const turn = batch.prisonPlayerTurnSerial ?? batch.releaseOnTurnNumber;
        return turn != null && Number.isFinite(Number(turn)) ? Number(turn) : Infinity;
    }));
}

export function syncPrisonSlots(players = []) {
    const occupied = new Set();
    const waiting = [];
    const changed = new Set();
    const assign = (player, slot) => {
        if (player.prisonSlot === slot) return;
        player.prisonSlot = slot;
        changed.add(player);
    };

    for (const player of players) {
        if (!hasPrisoners(player)) {
            if (player.prisonSlot != null) assign(player, null);
            continue;
        }
        const slot = player.prisonSlot;
        if (Number.isInteger(slot) && slot >= 1 && slot <= PRISON_SLOT_COUNT && !occupied.has(slot)) {
            occupied.add(slot);
            continue;
        }
        if (slot != null) assign(player, null);
        waiting.push(player);
    }

    waiting.sort((a, b) => firstArrestTurn(a) - firstArrestTurn(b));
    for (const player of waiting) {
        const slot = [1, 2, 3].find(number => !occupied.has(number));
        if (slot === undefined) break;
        assign(player, slot);
        occupied.add(slot);
    }
    return [...changed];
}
