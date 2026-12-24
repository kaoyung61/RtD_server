// Both location dice are d10. A missing map position is rolled again.
function rollLocationDie(valid, random) {
    const rolls = [];
    let value;
    do {
        value = Math.floor(random() * 10) + 1;
        rolls.push(value);
    } while (value < 9 && !valid(value));
    return { value, rolls };
}

export function selectPoliceRaidTarget(groups, attackTerritoryID, random = Math.random) {
    if (!groups.some(group => group?.length)) return { districtRoll: 0, territoryRoll: 0, error: "invalidMap" };
    const district = rollLocationDie(value => Boolean(groups[value - 1]?.length), random);
    const selectedRegion = district.value <= 8 ? groups[district.value - 1] : null;
    const territory = rollLocationDie(value => selectedRegion ? value <= selectedRegion.length : true, random);
    const districtRoll = district.value;
    const territoryRoll = territory.value;
    const result = { districtRoll, territoryRoll, districtRolls: district.rolls, territoryRolls: territory.rolls };

    // The district die decides when both dice show special results.
    const special = districtRoll >= 9 ? districtRoll : territoryRoll >= 9 ? territoryRoll : null;
    if (special === 10) return { ...result, cancelled: true, reason: "rolledTen" };
    if (special === 9) {
        if (attackTerritoryID == null) return { ...result, error: "attackTerritoryUnknown" };
        return { ...result, territoryID: Number(attackTerritoryID), attackTarget: true };
    }
    return { ...result, territoryID: selectedRegion[territoryRoll - 1] };
}
