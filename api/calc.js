// api/calc.js — Pokémon Showdown Damage Calculator Serverless Function
// Powered by @smogon/calc (https://github.com/smogon/damage-calc)
// Deploy on Vercel — handles all Gen 1-9 damage math server-side

const { calculate, Generations, Pokemon, Move, Field, Side } = require('@smogon/calc');

// ─── Constants ───────────────────────────────────────────────────────────────

const VALID_WEATHER = ['Sun', 'Rain', 'Sand', 'Snow', 'Hail'];
const VALID_TERRAIN = ['Electric', 'Grassy', 'Misty', 'Psychic'];
const VALID_STATUS   = ['brn', 'par', 'psn', 'tox', 'slp', 'frz'];
const VALID_GAMETYPE = ['Singles', 'Doubles'];

/**
 * poke-env (and other sources) emit 'unknown_item' when the held item is not
 * yet known.  @smogon/calc tries to look the string up in its item table and
 * then dereferences the result without a null-check, crashing with:
 *   "Cannot read properties of undefined (reading 'megaStone')"
 *
 * Any item string that isn't in the calc's item database must be stripped to
 * undefined so the calc treats the Pokémon as holding no item.
 */
function sanitizeItem(gen, raw) {
    if (raw === null || raw === undefined || raw === '') return undefined;
    // gen.items.get() normalises to lowercase+no-spaces before looking up
    const found = gen.items.get(raw);
    return found ? raw : undefined;  // drop anything the calc doesn't know
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Clamp a generation number to the supported [1, 9] range.
 */
function resolveGen(raw) {
    const n = parseInt(raw ?? 9, 10);
    if (isNaN(n) || n < 1 || n > 9) throw new RangeError(`gen must be 1–9, got "${raw}"`);
    return n;
}

/**
 * Turns the 16-element rolls array (or nested array for multi-hit) into a
 * probability distribution over unique damage values.  For multi-hit moves
 * the per-hit rolls are summed over each combination; we approximate by
 * computing min/max/mean across hits instead (exact combinatorics explode).
 */
function buildDistribution(damage, defenderHP) {
    if (!Array.isArray(damage) || damage.length === 0) return null;

    // Multi-hit: damage is an array of roll arrays, one per hit
    const isMultiHit = Array.isArray(damage[0]);
    let rolls;
    if (isMultiHit) {
        // Sum all hits across the 16 rolls for each hit slot
        const numRolls = damage[0].length; // always 16
        rolls = Array.from({ length: numRolls }, (_, i) =>
            damage.reduce((acc, hitRolls) => acc + hitRolls[i], 0)
        );
    } else {
        rolls = damage;
    }

    const sorted = [...rolls].sort((a, b) => a - b);
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    const mean = Math.round(rolls.reduce((a, b) => a + b, 0) / rolls.length);

    // Unique roll counts for probability table
    const freq = {};
    for (const v of rolls) freq[v] = (freq[v] ?? 0) + 1;
    const probTable = Object.entries(freq)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([dmg, count]) => ({
            damage: Number(dmg),
            pct: defenderHP ? +((Number(dmg) / defenderHP) * 100).toFixed(1) : null,
            prob: +((count / rolls.length) * 100).toFixed(1),
        }));

    return {
        min,
        max,
        mean,
        minPct: defenderHP ? +((min / defenderHP) * 100).toFixed(1) : null,
        maxPct: defenderHP ? +((max / defenderHP) * 100).toFixed(1) : null,
        rolls: probTable,
        numHits: isMultiHit ? damage.length : 1,
    };
}

/**
 * Build the AI-friendly description string from the result + metadata.
 * Designed to be parsed or embedded verbatim into an LLM prompt.
 */
function buildAISummary(result, dist, koChance, recovery, recoil, genNum) {
    const ko = koChance.text || 'unknown';
    const hitWord = dist?.numHits > 1 ? `${dist.numHits}-hit ` : '';
    const pctRange = dist ? `${dist.minPct}–${dist.maxPct}%` : '?–?%';

    let summary = `[Gen ${genNum}] ${result.desc()}`;

    // KO odds
    if (koChance.chance !== undefined) {
        const pct = koChance.chance === 1 ? '100' : ((koChance.chance ?? 0) * 100).toFixed(1);
        summary += `. KO chance: ${pct}% (${ko})`;
    } else {
        summary += `. ${ko}`;
    }

    // Multi-hit extra context
    if (dist?.numHits > 1) {
        summary += `. ${hitWord}move — each hit rolls independently.`;
    }

    // Recovery/recoil
    if (recovery?.text) summary += `. Recovery: ${recovery.text}`;
    if (recoil?.text)   summary += `. Recoil: ${recoil.text}`;

    return summary;
}

/**
 * Build a Pokemon instance, filling in only fields the caller provided.
 * Everything else falls back to @smogon/calc defaults.
 */
function buildPokemon(gen, data, label) {
    if (!data?.species) throw new TypeError(`${label}.species is required`);

    const opts = {};

    if (data.level    !== undefined) opts.level     = Number(data.level);
    if (data.nature   !== undefined) opts.nature    = data.nature;
    if (data.ability  !== undefined) opts.ability   = data.ability;
    if (data.abilityOn !== undefined) opts.abilityOn = Boolean(data.abilityOn);
    // Sanitize item: unknown/unrecognised strings (e.g. poke-env's "unknown_item",
    // "none", etc.) crash the calc internals — strip them to undefined instead.
    const item = sanitizeItem(gen, data.item);
    if (item !== undefined) opts.item = item;
    if (data.gender   !== undefined) opts.gender    = data.gender;
    // null status (poke-env sends null when no status) must be treated as absent
    if (data.status != null) {
        if (!VALID_STATUS.includes(data.status))
            throw new RangeError(`status must be one of [${VALID_STATUS.join(', ')}], got "${data.status}"`);
        opts.status = data.status;
    }
    // curHP: @smogon/calc wants an absolute HP value.
    // poke-env's pokemon.current_hp is a 0-100 percentage; if the caller passes
    // curHPPercent:true we back-calculate from the species' max HP instead.
    if (data.curHP !== undefined && data.curHP !== null) {
        if (data.curHPPercent) {
            // Build a temporary Pokemon to read the computed max HP, then scale
            const tempForHP = new Pokemon(gen, data.species, {
                level:  data.level  !== undefined ? Number(data.level) : 100,
                nature: data.nature || 'Serious',
                evs:    data.evs   || {},
                ivs:    data.ivs   || {},
            });
            const maxHP = tempForHP.originalCurHP;
            opts.curHP = Math.round((Number(data.curHP) / 100) * maxHP);
        } else {
            opts.curHP = Number(data.curHP);
        }
    }
    if (data.ivs     !== undefined) opts.ivs        = data.ivs;
    if (data.evs     !== undefined) opts.evs        = data.evs;
    if (data.dvs     !== undefined) opts.dvs        = data.dvs;   // Gen 1-2
    if (data.boosts  !== undefined) opts.boosts     = data.boosts;
    if (data.teraType !== undefined) opts.teraType  = data.teraType;
    if (data.isTera  !== undefined) opts.isTera     = Boolean(data.isTera);
    if (data.isDynamaxed !== undefined) opts.isDynamaxed = Boolean(data.isDynamaxed);
    if (data.dynamaxLevel !== undefined) opts.dynamaxLevel = Number(data.dynamaxLevel);
    if (data.alliesFainted !== undefined) opts.alliesFainted = Number(data.alliesFainted);
    if (data.boostedStat !== undefined) opts.boostedStat = data.boostedStat;
    if (data.happiness !== undefined) opts.happiness = Number(data.happiness);

    return new Pokemon(gen, data.species, opts);
}

/**
 * Build a Move instance from caller-supplied data.
 */
function buildMove(gen, data) {
    if (!data?.name) throw new TypeError('move.name is required');

    const opts = {};
    if (data.isCrit      !== undefined) opts.isCrit      = Boolean(data.isCrit);
    if (data.useZ        !== undefined) opts.useZ        = Boolean(data.useZ);
    if (data.useMax      !== undefined) opts.useMax      = Boolean(data.useMax);
    if (data.hits        !== undefined) opts.hits        = Number(data.hits);     // manual override
    if (data.timesUsed   !== undefined) opts.timesUsed   = Number(data.timesUsed); // Rollout, Fury Cutter
    if (data.timesUsedWithMetronome !== undefined)
        opts.timesUsedWithMetronome = Number(data.timesUsedWithMetronome);
    if (data.isStellarFirstUse !== undefined)
        opts.isStellarFirstUse = Boolean(data.isStellarFirstUse);
    if (data.overrides   !== undefined) opts.overrides   = data.overrides; // { bp, type, category, ... }

    return new Move(gen, data.name, opts);
}

/**
 * Build a Side (hazards / screens / misc) from caller-supplied data.
 */
function buildSide(data) {
    if (!data) return new Side();
    return new Side({
        spikes:         data.spikes          ? Number(data.spikes)         : undefined,
        isSR:           data.isSR            ? Boolean(data.isSR)          : undefined,
        steelsurge:     data.steelsurge      ? Boolean(data.steelsurge)    : undefined,
        isReflect:      data.isReflect       ? Boolean(data.isReflect)     : undefined,
        isLightScreen:  data.isLightScreen   ? Boolean(data.isLightScreen) : undefined,
        isAuroraVeil:   data.isAuroraVeil    ? Boolean(data.isAuroraVeil)  : undefined,
        isTailwind:     data.isTailwind      ? Boolean(data.isTailwind)    : undefined,
        isHelpingHand:  data.isHelpingHand   ? Boolean(data.isHelpingHand) : undefined,
        isFriendGuard:  data.isFriendGuard   ? Boolean(data.isFriendGuard) : undefined,
        isProtected:    data.isProtected     ? Boolean(data.isProtected)   : undefined,
        isSeeded:       data.isSeeded        ? Boolean(data.isSeeded)      : undefined,
        isSaltCured:    data.isSaltCured     ? Boolean(data.isSaltCured)   : undefined,
        isForesight:    data.isForesight     ? Boolean(data.isForesight)   : undefined,
        isPowerSpot:    data.isPowerSpot     ? Boolean(data.isPowerSpot)   : undefined,
        isBattery:      data.isBattery       ? Boolean(data.isBattery)     : undefined,
        isSteelySpirit: data.isSteelySpirit  ? Boolean(data.isSteelySpirit): undefined,
        isFlowerGift:   data.isFlowerGift    ? Boolean(data.isFlowerGift)  : undefined,
        isSwitching:    data.isSwitching     ? data.isSwitching            : undefined,
        vinelash:       data.vinelash        ? Boolean(data.vinelash)      : undefined,
        wildfire:       data.wildfire        ? Boolean(data.wildfire)      : undefined,
        cannonade:      data.cannonade       ? Boolean(data.cannonade)     : undefined,
        volcalith:      data.volcalith       ? Boolean(data.volcalith)     : undefined,
    });
}

/**
 * Build the Field from caller-supplied data.
 */
function buildField(data) {
    if (!data) return new Field();
    if (data.weather && !VALID_WEATHER.includes(data.weather))
        throw new RangeError(`weather must be one of [${VALID_WEATHER.join(', ')}]`);
    if (data.terrain && !VALID_TERRAIN.includes(data.terrain))
        throw new RangeError(`terrain must be one of [${VALID_TERRAIN.join(', ')}]`);
    if (data.gameType && !VALID_GAMETYPE.includes(data.gameType))
        throw new RangeError(`gameType must be "Singles" or "Doubles"`);

    return new Field({
        weather:         data.weather        || undefined,
        terrain:         data.terrain        || undefined,
        gameType:        data.gameType       || undefined,
        isMagicRoom:     data.isMagicRoom    ? Boolean(data.isMagicRoom)    : undefined,
        isWonderRoom:    data.isWonderRoom   ? Boolean(data.isWonderRoom)   : undefined,
        isGravity:       data.isGravity      ? Boolean(data.isGravity)      : undefined,
        isAuraBreak:     data.isAuraBreak    ? Boolean(data.isAuraBreak)    : undefined,
        isFairyAura:     data.isFairyAura    ? Boolean(data.isFairyAura)    : undefined,
        isDarkAura:      data.isDarkAura     ? Boolean(data.isDarkAura)     : undefined,
        isBeadsOfRuin:   data.isBeadsOfRuin  ? Boolean(data.isBeadsOfRuin)  : undefined,
        isSwordOfRuin:   data.isSwordOfRuin  ? Boolean(data.isSwordOfRuin)  : undefined,
        isTabletsOfRuin: data.isTabletsOfRuin? Boolean(data.isTabletsOfRuin): undefined,
        isVesselOfRuin:  data.isVesselOfRuin ? Boolean(data.isVesselOfRuin) : undefined,
        attackerSide:    buildSide(data.attackerSide),
        defenderSide:    buildSide(data.defenderSide),
    });
}

// ─── Handler ─────────────────────────────────────────────────────────────────

module.exports = async function handler(req, res) {
    // CORS headers for browser callers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') return res.status(204).end();

    // Only allow GET and POST
    if (!['GET', 'POST'].includes(req.method)) {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    // Support both GET (query params as JSON strings) and POST (JSON body)
    let body;
    try {
        if (req.method === 'GET') {
            body = {
                gen:       req.query.gen,
                attacker:  req.query.attacker  ? JSON.parse(req.query.attacker)  : undefined,
                defender:  req.query.defender  ? JSON.parse(req.query.defender)  : undefined,
                move:      req.query.move      ? JSON.parse(req.query.move)      : undefined,
                field:     req.query.field     ? JSON.parse(req.query.field)     : undefined,
            };
        } else {
            body = req.body;
        }
    } catch (parseErr) {
        return res.status(400).json({ error: `JSON parse error: ${parseErr.message}` });
    }

    try {
        const genNum    = resolveGen(body.gen);
        const gen       = Generations.get(genNum);
        const attacker  = buildPokemon(gen, body.attacker, 'attacker');
        const defender  = buildPokemon(gen, body.defender, 'defender');
        const move      = buildMove(gen, body.move);
        const field     = buildField(body.field);

        const result    = calculate(gen, attacker, defender, move, field);

        const koChance  = result.kochance();
        const recovery  = result.recovery();
        const recoil    = result.recoil();
        const dist      = buildDistribution(result.damage, result.defender.originalCurHP);
        const aiSummary = buildAISummary(result, dist, koChance, recovery, recoil, genNum);

        return res.status(200).json({
            // ── AI-friendly top-level summary ──────────────────────────────────────
            summary: aiSummary,

            // ── KO probability ─────────────────────────────────────────────────────
            ko: {
                n:      koChance.n,
                chance: koChance.chance ?? null,
                text:   koChance.text,
                // Percentage rounded for easy consumption
                pct:    koChance.chance !== undefined
                    ? +(koChance.chance * 100).toFixed(1)
                    : null,
            },

            // ── Damage distribution ────────────────────────────────────────────────
            damage: dist,

            // ── Side effects ───────────────────────────────────────────────────────
            recovery: recovery.text || null,
            recoil:   recoil.text   || null,

            // ── Human-readable Smogon-style description ────────────────────────────
            desc:     result.desc(),
            fullDesc: result.fullDesc(),

            // ── Defender context ───────────────────────────────────────────────────
            defenderHP: result.defender.originalCurHP,

            // ── Raw structured descriptor (useful for debugging / logging) ─────────
            rawDesc: result.rawDesc,

            // ── Meta ───────────────────────────────────────────────────────────────
            gen: genNum,
        });

    } catch (err) {
        const status = err instanceof TypeError || err instanceof RangeError ? 400 : 500;
        return res.status(status).json({
            error: err.message,
            type:  err.constructor.name,
        });
    }
};