'use strict';

const config = require('./config');
let Groq = null;

try {
    Groq = require('groq-sdk');
} catch (e) {
    Groq = null;
}

let groqClient = null;
function getClient() {
    if (!groqClient && config.groqApiKey && Groq) {
        groqClient = new Groq({ apiKey: config.groqApiKey });
    }
    return groqClient;
}

/**
 * Recursively removes all asterisk (*) characters from strings, arrays, and objects.
 */
function stripAsterisks(val) {
    if (typeof val === 'string') {
        return val.replace(/\*/g, '').trim();
    }
    if (Array.isArray(val)) {
        return val.map(stripAsterisks);
    }
    if (val && typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
            out[k] = stripAsterisks(v);
        }
        return out;
    }
    return val;
}

/**
 * Deterministic fallback analysis when GROQ_API_KEY is not configured or offline.
 */
function generateFallbackAnalytics(data) {
    const session = data.session || {};
    const summary = data.summary || {};
    const hits = session.totalHits || 0;
    const score = session.totalScore || 0;
    const speed = session.speedMultiplier || 1.0;
    const speedBonus = session.speedBonusPercent || 0;
    const hpm = summary.hitsPerMinute || 0;

    let rating = 'C';
    let title = 'Rookie Challenger';

    if (score >= 200 || hits >= 10) {
        rating = 'S';
        title = 'The Lightning Marksman';
    } else if (score >= 140 || hits >= 7) {
        rating = 'A+';
        title = 'Velocity Striker';
    } else if (score >= 90 || hits >= 5) {
        rating = 'A';
        title = 'Pace Setter';
    } else if (score >= 40 || hits >= 3) {
        rating = 'B';
        title = 'Steadfast Thrower';
    }

    const strengths = [];
    const improvements = [];

    if (speedBonus > 0) {
        strengths.push(`Adapted to ${speed}x wheel speed (+${speedBonus}% acceleration) as consecutive hits landed.`);
    } else {
        improvements.push('Aim for consecutive hits early to spin up momentum and ramp up score velocity.');
    }

    if (hpm >= 8) {
        strengths.push(`Superb rhythm with ${hpm} hits/min cadence.`);
    } else {
        improvements.push(`Pacing was ${hpm} hits/min; tightening throw intervals will substantially boost your total.`);
    }

    if (summary.longestGapMs && summary.longestGapMs > 15000) {
        improvements.push(`Longest hesitation was ${Math.round(summary.longestGapMs / 1000)}s; try not to overthink when the wheel accelerates.`);
    } else if (hits > 2) {
        strengths.push('Consistent cadence with minimal hesitation between throws.');
    }

    return {
        isAiGenerated: false,
        provider: 'Wheels of Wins AI Core',
        model: 'heuristic-engine',
        rating,
        title,
        summary: `${session.playerName || 'Player'} posted a score of ${score} pts with ${hits} registered hits, pushing the wheel to ${speed}x speed.`,
        speedAnalysis: speedBonus > 0
            ? `Wheel spin accelerated by +${speedBonus}% over the course of the session. Handled increased rotational difficulty effectively.`
            : 'Wheel remained at base 1.0x speed. Land consecutive target hits to engage dynamic speed multipliers.',
        accuracyAnalysis: session.accuracy !== null
            ? `Accuracy registered at ${session.accuracy}%. Target control was ${session.accuracy >= 70 ? 'elite' : 'developing'}.`
            : 'Target selection favored active zones across the wheel segments.',
        paceAnalysis: summary.avgIntervalMs
            ? `Average strike interval was ${(summary.avgIntervalMs / 1000).toFixed(1)}s between hits.`
            : 'Throw cadence recorded.',
        strengths: strengths.slice(0, 3),
        improvements: improvements.slice(0, 3),
        coachTip: hits >= 5
            ? 'Great job handling the speed increase! Focus on the highest-value segment (Target 5) during the final 15 seconds.'
            : 'Track the target rotation rhythm before releasing; each hit adds 10% wheel speed, so anticipate the new spin rate immediately.',
        note: !config.groqApiKey ? 'Set GROQ_API_KEY in .env for custom real-time Groq LLM performance coaching.' : null
    };
}

/**
 * Analyzes a completed game session using Groq AI.
 */
async function analyzeGameSession(exportData) {
    const client = getClient();
    const fallback = generateFallbackAnalytics(exportData);

    if (!client) {
        return fallback;
    }

    const s = exportData.session;
    const sum = exportData.summary;

    const prompt = `Analyze this finished arcade spinning-wheel game session telemetry:
- Player: ${s.playerName}
- Total Score: ${s.totalScore}
- Total Hits: ${s.totalHits}
- Final Wheel Spin Speed: ${s.speedMultiplier}x (+${s.speedBonusPercent}% acceleration caused by hits)
- Hits Per Minute: ${sum.hitsPerMinute}
- Average Hit Interval: ${sum.avgIntervalMs ? sum.avgIntervalMs + 'ms' : 'N/A'}
- Longest Gap Between Hits: ${sum.longestGapMs ? sum.longestGapMs + 'ms' : 'N/A'}
- First Hit: ${sum.firstHitMs ? sum.firstHitMs + 'ms' : 'N/A'}
- Target Distribution: ${JSON.stringify(sum.perTarget || {})}

Remember: Every target hit automatically accelerates the wheel spin speed by 10% (+10% per hit).
Provide an energetic, witty, insightful, and professional game analysis in JSON format with these exact keys:
{
  "rating": "S" | "A+" | "A" | "B" | "C",
  "title": "Short creative title (e.g. The Velocity Sharpshooter)",
  "summary": "2-3 sentences summarizing their game performance",
  "speedAnalysis": "Insight on how they adapted as the wheel accelerated by 10% per hit",
  "accuracyAnalysis": "Assessment of precision and target choice",
  "paceAnalysis": "Critique of their rhythm, intervals, and clutch timing",
  "strengths": ["strength 1", "strength 2"],
  "improvements": ["improvement 1", "improvement 2"],
  "coachTip": "One punchy coaching tip for next game"
}`;

    try {
        const completion = await client.chat.completions.create({
            model: config.groqModel || 'openai/gpt-oss-120b',
            messages: [
                {
                    role: 'system',
                    content: 'You are the official AI Performance Coach for Wheels of Wins. Maintain an authoritative, formal, and professional tone. NEVER use asterisks (*) anywhere in your text. Do NOT use markdown bold (**) or italics (*). Respond ONLY with a valid JSON object matching the requested schema.'
                },
                {
                    role: 'user',
                    content: prompt
                }
            ],
            temperature: 0.5,
            response_format: { type: 'json_object' }
        });

        const raw = completion.choices[0]?.message?.content;
        const parsed = JSON.parse(raw);

        return stripAsterisks({
            isAiGenerated: true,
            provider: 'Groq Cloud',
            model: config.groqModel || 'openai/gpt-oss-120b',
            rating: parsed.rating || fallback.rating,
            title: parsed.title || fallback.title,
            summary: parsed.summary || fallback.summary,
            speedAnalysis: parsed.speedAnalysis || fallback.speedAnalysis,
            accuracyAnalysis: parsed.accuracyAnalysis || fallback.accuracyAnalysis,
            paceAnalysis: parsed.paceAnalysis || fallback.paceAnalysis,
            strengths: Array.isArray(parsed.strengths) && parsed.strengths.length ? parsed.strengths : fallback.strengths,
            improvements: Array.isArray(parsed.improvements) && parsed.improvements.length ? parsed.improvements : fallback.improvements,
            coachTip: parsed.coachTip || fallback.coachTip
        });
    } catch (err) {
        console.warn('Groq AI call failed, falling back to heuristic engine:', err.message);
        fallback.groqError = err.message;
        return stripAsterisks(fallback);
    }
}

/**
 * Analyzes a player's lifetime statistics and career progression using Groq AI.
 */
async function analyzePlayerLifetime(playerStats, recentGames = []) {
    const client = getClient();

    const fallback = {
        isAiGenerated: false,
        provider: 'Wheels of Wins AI Core',
        model: 'heuristic-engine',
        playerCode: playerStats.playerCode,
        playerName: playerStats.name,
        careerArchetype: playerStats.gamesPlayed >= 5 ? 'Seasoned Challenger' : 'Rising Contender',
        consistencyScore: Math.min(100, Math.round(50 + (playerStats.gamesPlayed * 5))),
        overallAssessment: `${playerStats.name} has played ${playerStats.gamesPlayed} game(s) with a career high score of ${playerStats.highestScore}.`,
        coachingFocus: 'Work on early combo generation to capitalize on accelerated wheel speed scoring bonuses.',
        note: !config.groqApiKey ? 'Set GROQ_API_KEY in .env for custom real-time Groq LLM career coaching.' : null
    };

    if (!client) {
        return fallback;
    }

    const prompt = `Analyze this arcade player's lifetime career stats in Wheels of Wins:
- Player: ${playerStats.name} (${playerStats.playerCode})
- Games Played: ${playerStats.gamesPlayed}
- Lifetime Total Score: ${playerStats.totalScore}
- Highest Score: ${playerStats.highestScore}
- Average Score: ${playerStats.averageScore}
- Total Hits: ${playerStats.totalHits}
- Accuracy: ${playerStats.accuracy !== null ? playerStats.accuracy + '%' : 'N/A'}
- Recent Game Scores: ${JSON.stringify(recentGames.map(g => ({ score: g.total_score, hits: g.total_hits })))}

Return a valid JSON object matching this schema:
{
  "careerArchetype": "Catchy archetype name (e.g. Master Gunslinger, Clutch Performer)",
  "consistencyScore": 0-100 number,
  "overallAssessment": "2-3 sentences evaluating their overall journey and competitive threat",
  "coachingFocus": "Key technique or strategy to unlock higher tier leaderboard spots"
}`;

    try {
        const completion = await client.chat.completions.create({
            model: config.groqModel || 'openai/gpt-oss-120b',
            messages: [
                {
                    role: 'system',
                    content: 'You are the head AI scout and coach for Wheels of Wins. Maintain an authoritative, formal, and professional tone. NEVER use asterisks (*) anywhere. Do NOT use markdown bold (**) or italics (*). Respond ONLY with a valid JSON object.'
                },
                {
                    role: 'user',
                    content: prompt
                }
            ],
            temperature: 0.5,
            response_format: { type: 'json_object' }
        });

        const raw = completion.choices[0]?.message?.content;
        const parsed = JSON.parse(raw);

        return stripAsterisks({
            isAiGenerated: true,
            provider: 'Groq Cloud',
            model: config.groqModel || 'openai/gpt-oss-120b',
            playerCode: playerStats.playerCode,
            playerName: playerStats.name,
            careerArchetype: parsed.careerArchetype || fallback.careerArchetype,
            consistencyScore: typeof parsed.consistencyScore === 'number' ? parsed.consistencyScore : fallback.consistencyScore,
            overallAssessment: parsed.overallAssessment || fallback.overallAssessment,
            coachingFocus: parsed.coachingFocus || fallback.coachingFocus
        });
    } catch (err) {
        console.warn('Groq lifetime analysis failed:', err.message);
        fallback.groqError = err.message;
        return stripAsterisks(fallback);
    }
}

/**
 * Analyzes leaderboard player scores, tier cutoffs, and competitive difficulty using Groq AI.
 */
async function analyzeLeaderboard(players = []) {
    const client = getClient();
    const totalRanked = players.length;
    const topScore = players[0]?.bestScore || 0;
    const topName = players[0]?.name || 'No Champion Yet';
    const podiumScore = players[2]?.bestScore || (players.length > 0 ? players[players.length - 1].bestScore : 0);
    const avgScore = totalRanked > 0
        ? Math.round(players.reduce((sum, p) => sum + (p.bestScore || 0), 0) / totalRanked)
        : 0;

    const sTierCount = players.filter(p => p.bestScore >= 200).length;
    const aTierCount = players.filter(p => p.bestScore >= 140 && p.bestScore < 200).length;
    const bTierCount = players.filter(p => p.bestScore >= 80 && p.bestScore < 140).length;

    let difficultyRating = 'OPEN FIELD';
    if (topScore >= 200) difficultyRating = 'EXTREME (S-TIER DOMINANCE)';
    else if (topScore >= 140) difficultyRating = 'HIGH TIER (COMPETITIVE)';
    else if (topScore >= 80) difficultyRating = 'BALANCED (CHALLENGER)';

    const fallback = {
        isAiGenerated: false,
        provider: 'Wheels of Wins AI Core',
        model: 'heuristic-engine',
        difficultyRating,
        topScore,
        topPlayerName: topName,
        podiumScore,
        averageScore: avgScore,
        totalRanked,
        tierSpread: `${sTierCount} S-Tier • ${aTierCount} A-Tier • ${bTierCount} B-Tier`,
        competitionSummary: totalRanked === 0
            ? 'The leaderboard is currently uncontested! Play a game to claim Rank #1.'
            : `${topName} commands Rank #1 with ${topScore} pts. Reaching the Top 3 podium requires a minimum of ${podiumScore} pts.`,
        climbingTip: totalRanked === 0
            ? 'First player on the board sets the benchmark for all future challengers.'
            : `To overtake the podium threshold (${podiumScore} pts), focus on consecutive hits to build wheel momentum and aim for high-multiplier sectors.`,
        note: !config.groqApiKey ? 'Set GROQ_API_KEY in .env for custom real-time Groq LLM leaderboard analysis.' : null
    };

    if (!client || totalRanked === 0) {
        return fallback;
    }

    const prompt = `Analyze this competitive arcade dartboard leaderboard telemetry:
- Ranked Players Count: ${totalRanked}
- Top Score (#1): ${topScore} pts by ${topName}
- Podium (Top 3) Threshold: ${podiumScore} pts
- Average Score: ${avgScore} pts
- Tier Breakdown: ${sTierCount} S-Tier, ${aTierCount} A-Tier, ${bTierCount} B-Tier
- Top Competitors: ${JSON.stringify(players.slice(0, 5).map(p => ({ rank: p.rank, name: p.name, score: p.bestScore, tier: p.tier })))}

Provide an energetic, witty, and competitive AI analysis of the leaderboard in JSON format:
{
  "difficultyRating": "Short rating e.g. EXTREME (S-TIER DOMINANCE) or HIGH TIER (COMPETITIVE)",
  "competitionSummary": "2-3 sentences evaluating the leaderboard state and the dominance or rivalry among top players",
  "climbingTip": "Tactical advice on score pacing and strategy to break into the Top 3 podium"
}`;

    try {
        const completion = await client.chat.completions.create({
            model: config.groqModel || 'openai/gpt-oss-120b',
            messages: [
                {
                    role: 'system',
                    content: 'You are the head esports and arcade performance analyst for Wheels of Wins. Maintain an authoritative, formal, and professional tone. NEVER use asterisks (*) anywhere. Do NOT use markdown bold (**) or italics (*). Respond ONLY with a valid JSON object matching the requested schema.'
                },
                {
                    role: 'user',
                    content: prompt
                }
            ],
            temperature: 0.5,
            response_format: { type: 'json_object' }
        });

        const raw = completion.choices[0]?.message?.content;
        const parsed = JSON.parse(raw);

        return stripAsterisks({
            isAiGenerated: true,
            provider: 'Groq Cloud',
            model: config.groqModel || 'openai/gpt-oss-120b',
            difficultyRating: parsed.difficultyRating || fallback.difficultyRating,
            topScore,
            topPlayerName: topName,
            podiumScore,
            averageScore: avgScore,
            totalRanked,
            tierSpread: fallback.tierSpread,
            competitionSummary: parsed.competitionSummary || fallback.competitionSummary,
            climbingTip: parsed.climbingTip || fallback.climbingTip
        });
    } catch (err) {
        console.warn('Groq leaderboard analysis failed:', err.message);
        fallback.groqError = err.message;
        return stripAsterisks(fallback);
    }
}

/**
 * Generates pre-game tactical scout briefing before a player clicks START.
 */
async function analyzePreGame(playerStats, topLeaderboardScore = 0) {
    const client = getClient();
    const pb = playerStats?.highestScore || 0;
    const name = playerStats?.name || 'Challenger';
    const games = playerStats?.gamesPlayed || 0;

    let projectedTier = 'TARGET: B-TIER (80+ PTS)';
    let targetGoal = 'Score 80+ Points on Debut';
    if (pb >= 180) {
        projectedTier = 'TARGET: S-TIER (200+ PTS)';
        targetGoal = `Defend S-Tier & Crush PB (${pb} pts)`;
    } else if (pb >= 120) {
        projectedTier = 'TARGET: A-TIER (140+ PTS)';
        targetGoal = `Push Past ${pb} pts for A-Tier Supremacy`;
    } else if (pb > 0) {
        projectedTier = 'TARGET: A-TIER (140+ PTS)';
        targetGoal = `Beat Personal Best (${pb} pts)`;
    }

    const fallback = {
        isAiGenerated: false,
        provider: 'Wheels of Wins AI Core',
        model: 'heuristic-engine',
        playerName: name,
        projectedTier,
        targetGoal,
        tacticalBriefing: games === 0
            ? `Welcome to your first run, ${name}! Your objective is to calibrate your aim early and establish a baseline score.`
            : `${name}, your current Personal Best is ${pb} pts across ${games} matches. Today's target is to beat that record!`,
        speedManagementStrategy: 'The wheel accelerates by +10% on every hit. Secure your initial points early on Target 4 and 5 before rotation peaks!',
        note: !config.groqApiKey ? 'Set GROQ_API_KEY in .env for custom real-time Groq LLM pre-game scouting.' : null
    };

    if (!client) {
        return fallback;
    }

    const prompt = `Provide a fast pre-game tactical briefing for a player about to start a 60-second round of Wheels of Wins:
- Player: ${name}
- Games Played: ${games}
- Personal Best: ${pb} pts
- Career Average Score: ${playerStats?.averageScore || 0} pts
- Current Server High Score: ${topLeaderboardScore} pts

Core Game Mechanic Reminder: Every target hit accelerates the wheel's spin speed by 10% (+10% per hit).
Return a JSON object:
{
  "projectedTier": "e.g. TARGET: S-TIER (200+ PTS)",
  "targetGoal": "Inspiring target headline e.g. Smash Personal Best (140 pts)",
  "tacticalBriefing": "2 sentences of motivational tactical pre-game scouting briefing",
  "speedManagementStrategy": "Specific advice on handling the wheel speed ramping up 10% per hit"
}`;

    try {
        const completion = await client.chat.completions.create({
            model: config.groqModel || 'openai/gpt-oss-120b',
            messages: [
                {
                    role: 'system',
                    content: 'You are the pre-game AI Performance Scout for Wheels of Wins. Maintain an authoritative, formal, and professional tone. NEVER use asterisks (*) anywhere. Do NOT use markdown bold (**) or italics (*). Respond ONLY with a valid JSON object matching the requested schema.'
                },
                {
                    role: 'user',
                    content: prompt
                }
            ],
            temperature: 0.5,
            response_format: { type: 'json_object' }
        });

        const raw = completion.choices[0]?.message?.content;
        const parsed = JSON.parse(raw);

        return stripAsterisks({
            isAiGenerated: true,
            provider: 'Groq Cloud',
            model: config.groqModel || 'openai/gpt-oss-120b',
            playerName: name,
            projectedTier: parsed.projectedTier || fallback.projectedTier,
            targetGoal: parsed.targetGoal || fallback.targetGoal,
            tacticalBriefing: parsed.tacticalBriefing || fallback.tacticalBriefing,
            speedManagementStrategy: parsed.speedManagementStrategy || fallback.speedManagementStrategy
        });
    } catch (err) {
        console.warn('Groq pre-game briefing failed:', err.message);
        fallback.groqError = err.message;
        return stripAsterisks(fallback);
    }
}

/**
 * Strict Domain-Restricted Q&A for Leaderboard & Wheel Game.
 * Strictly bounded to Wheels of Wins statistics and game rules; rejects off-topic generative prompts.
 */
async function answerLeaderboardQuery(userPrompt, contextData = {}) {
    const client = getClient();
    const cleanPrompt = (userPrompt || '').trim();

    if (!cleanPrompt) {
        return {
            isAllowed: true,
            answer: 'Mangyaring maglagay ng katanungan hinggil sa opisyal na talaan ng puntos o patakaran ng laro (halimbawa: Sino ang may pinakamataas na puntos?).'
        };
    }

    const players = contextData.players || [];
    const topPlayer = players[0] || null;
    const podiumScore = players[2]?.bestScore || (players.length ? players[players.length - 1].bestScore : 0);
    const totalRanked = players.length;

    // Professional fallback handler if Groq API is offline or unconfigured
    const generateFallbackAnswer = () => {
        const lower = cleanPrompt.toLowerCase();

        // Check if off-topic
        const offTopicWords = [
            'recipe', 'ulam', 'luto', 'tula', 'poem', 'essay', 'sanaysay',
            'president', 'pangulo', 'politika', 'math', 'homework', 'assignment',
            'code', 'javascript', 'python', 'weather', 'chismis', 'love advice',
            'sino si rizal', 'tell me a joke', 'who created', 'sing'
        ];
        const isOffTopic = offTopicWords.some(w => lower.includes(w));
        if (isOffTopic) {
            return {
                isAllowed: false,
                answer: 'Ipinagbibigay-alam na ang sistemang ito ay eksklusibong nakatalaga para sa mga opisyal na datos, talaan ng puntos, at patakaran ng larong Wheels of Wins. Hindi pinahihintulutan ang pagtugon sa mga paksang labas sa saklaw ng naturang laro.'
            };
        }

        if (totalRanked === 0) {
            return {
                isAllowed: true,
                answer: 'Sa kasalukuyan ay wala pang naitalang opisyal na laro sa talaan. Magsimula ng laro upang maitatag ang unang opisyal na rekord.'
            };
        }

        if (lower.includes('pinaka mataas') || lower.includes('pinakamataas') || lower.includes('highest') || lower.includes('#1') || lower.includes('rank 1') || lower.includes('champion') || lower.includes('una') || lower.includes('sino ang panalo')) {
            return {
                isAllowed: true,
                answer: `Batay sa kasalukuyang opisyal na talaan, ang manlalarong may pinakamataas na puntos sa Rank 1 ay si ${topPlayer.name} na nagtala ng ${topPlayer.bestScore} puntos (${topPlayer.tier || 'S-TIER'}) mula sa ${topPlayer.gamesPlayed} opisyal na laro.`
            };
        }

        if (lower.includes('top 3') || lower.includes('podium') || lower.includes('top three') || lower.includes('tatlo')) {
            const top3 = players.slice(0, 3).map((p, idx) => `Rank ${idx + 1}: ${p.name} (${p.bestScore} puntos)`).join(', ');
            return {
                isAllowed: true,
                answer: `Ang kasalukuyang talaan ng Podium (Top 3) ay binubuo nina: ${top3}. Kinakailangan ng higit sa ${podiumScore} puntos upang makapasok sa podium.`
            };
        }

        if (lower.includes('speed') || lower.includes('bilis') || lower.includes('spin') || lower.includes('ikot')) {
            return {
                isAllowed: true,
                answer: 'Ang bilis ng pag-ikot ng wheel ay nagsisimula sa pamantayang 1.0x (100% base speed). Sa bawat matagumpay na target hit, awtomatikong tumataas ang bilis ng 10% (+0.1x bawat hit).'
            };
        }

        if (lower.includes('tier') || lower.includes('s-tier') || lower.includes('rank')) {
            return {
                isAllowed: true,
                answer: 'Pamantayan ng Score Tiers: S-Tier (200+ puntos), A-Tier (140 hanggang 199 puntos), B-Tier (80 hanggang 139 puntos), at C-Tier (mas mababa sa 80 puntos).'
            };
        }

        if (lower.includes('target') || lower.includes('point') || lower.includes('puntos') || lower.includes('scoring') || lower.includes('rules')) {
            return {
                isAllowed: true,
                answer: 'Opisyal na Talahanayan ng Puntos: Target 1 = 10 puntos, Target 2 = 20 puntos, Target 3 = 30 puntos, Target 4 = 40 puntos, at Target 5 = 50 puntos. Ang bawat laban ay may takdang tagal na 60 segundo.'
            };
        }

        if (lower.includes('average') || lower.includes('karaniwan')) {
            const avg = Math.round(players.reduce((sum, p) => sum + p.bestScore, 0) / players.length);
            return {
                isAllowed: true,
                answer: `Ang pangkalahatang average ng pinakamataas na puntos ng ${players.length} na manlalaro sa talaan ay ${avg} puntos.`
            };
        }

        // Search for specific player by name
        for (const p of players) {
            if (lower.includes(p.name.toLowerCase())) {
                return {
                    isAllowed: true,
                    answer: `Ang manlalarong si ${p.name} ay kasalukuyang nasa Rank ${p.rank} na may pinakamataas na rekord na ${p.bestScore} puntos (${p.tier}), ${p.gamesPlayed} na naitalang laro, at average na ${p.averageScore} puntos bawat laro.`
                };
            }
        }

        return {
            isAllowed: true,
            answer: `Kasalukuyang may ${totalRanked} na manlalaro sa talaan. Ang nangunguna sa Rank 1 ay si ${topPlayer.name} na may ${topPlayer.bestScore} puntos. Ang minimum threshold para sa podium ay ${podiumScore} puntos.`
        };
    };

    if (!client) {
        return stripAsterisks(generateFallbackAnswer());
    }

    const systemPrompt = `You are the official Wheels of Wins Leaderboard & Game Analytics Oracle.
CRITICAL MANDATES:
1. STRICT DOMAIN RESTRICTION: You are EXCLUSIVELY permitted to answer questions concerning the Wheels of Wins game, leaderboard rankings, player scores, historical stats, target scoring, and wheel mechanics.
2. STRICTLY FORBIDDEN: You must NEVER answer any general, creative, generative, academic, coding, or off-topic inquiries (e.g. recipes, writing poems or essays, history, celebrities, math, politics, other games, etc.).
3. REFUSAL PROTOCOL: If the user asks ANY question outside Wheels of Wins, you must formally decline with this exact tone:
   "Ipinagbibigay-alam na ang sistemang ito ay eksklusibong nakatalaga para sa mga opisyal na datos, talaan ng puntos, at patakaran ng larong Wheels of Wins. Hindi pinahihintulutan ang pagtugon sa mga paksang labas sa saklaw ng naturang laro." (or English equivalent if queried in English).
4. PROFESSIONAL TONE: Formulate every response in a formal, respectful, precise, and professional tone.
5. NO ASTERISKS: NEVER use the asterisk character (*) anywhere in your reply. Do not use markdown bolding (**) or markdown italics (*). Output clean plain text only without any asterisk characters.
6. LANGUAGE: Respond in the language used by the user (Tagalog/Taglish or English).

LIVE LEADERBOARD DATA:
- Total Ranked Players: ${totalRanked}
- Leaderboard Players: ${JSON.stringify(players.map(p => ({ rank: p.rank, name: p.name, bestScore: p.bestScore, gamesPlayed: p.gamesPlayed, averageScore: p.averageScore, tier: p.tier })))}
- Rank 1 Champion: ${topPlayer ? `${topPlayer.name} with ${topPlayer.bestScore} pts (${topPlayer.tier})` : 'None yet'}
- Top 3 (Podium) Threshold: ${podiumScore} pts
- Game Rules: 60-second timer per round. Scoring: Target 1 = 10pts, Target 2 = 20pts, Target 3 = 30pts, Target 4 = 40pts, Target 5 = 50pts.
- Dynamic Wheel Speed: Starts at 1.0x (100% speed), accelerates by +10% (+0.1x) after every target hit.`;

    try {
        const completion = await client.chat.completions.create({
            model: config.groqModel || 'openai/gpt-oss-120b',
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: cleanPrompt }
            ],
            temperature: 0.2
        });

        const answerText = completion.choices[0]?.message?.content?.trim();
        const rawAnswer = answerText || generateFallbackAnswer().answer;
        return stripAsterisks({
            isAllowed: true,
            isAiGenerated: true,
            provider: 'Groq Cloud',
            model: config.groqModel || 'openai/gpt-oss-120b',
            answer: rawAnswer
        });
    } catch (err) {
        console.warn('Groq leaderboard query failed:', err.message);
        const fb = generateFallbackAnswer();
        fb.groqError = err.message;
        return stripAsterisks(fb);
    }
}

module.exports = {
    analyzeGameSession,
    analyzePlayerLifetime,
    analyzeLeaderboard,
    analyzePreGame,
    answerLeaderboardQuery,
    generateFallbackAnalytics
};
