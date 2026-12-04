
(function () {
    'use strict';

    var API_BASE = location.protocol === 'file:'
        ? 'http://localhost:3000'
        : '';

    var app = document.getElementById('app');
    var collapseBtn = document.getElementById('collapseBtn');
    var links = document.querySelectorAll('.nav a');
    var views = ['home', 'game', 'dashboard', 'about'];

    var player = null;
    var session = null;

    /* --------------------------------------------------
       API HELPER
    -------------------------------------------------- */

    function api(path, options) {
        options = options || {};

        var init = {
            method: options.method || 'GET',
            headers: {},
            cache: 'no-store'
        };

        if (options.body) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(options.body);
        }

        return fetch(API_BASE + path, init)
            .then(function (res) {
                return res.json().catch(function () {
                    return {};
                }).then(function (data) {
                    if (!res.ok) {
                        var err = new Error(data.message || 'Request failed');
                        err.code = data.error;
                        err.status = res.status;
                        throw err;
                    }

                    return data;
                });
            });
    }

    /* --------------------------------------------------
       SIDEBAR
    -------------------------------------------------- */

    function setCollapsed(state) {
        app.classList.toggle('collapsed', state);

        collapseBtn.setAttribute('aria-expanded', String(!state));

        collapseBtn.setAttribute(
            'aria-label',
            state ? 'Expand navigation' : 'Collapse navigation'
        );

        try {
            localStorage.setItem('navCollapsed', state ? '1' : '0');
        } catch (e) {}
    }

    var saved = null;

    try {
        saved = localStorage.getItem('navCollapsed');
    } catch (e) {}

    setCollapsed(
        saved === null ? window.innerWidth < 800 : saved === '1'
    );

    collapseBtn.addEventListener('click', function () {
        setCollapsed(!app.classList.contains('collapsed'));
    });

    /* --------------------------------------------------
       REGISTRATION MODAL
    -------------------------------------------------- */

    var modal = document.getElementById('nameModal');
    var nameInput = document.getElementById('playerName');
    var nameError = document.getElementById('nameError');
    var continueBtn = document.getElementById('continueBtn');

    function openModal() {
        nameError.textContent = '';
        modal.classList.add('show');

        setTimeout(function () {
            nameInput.focus();
        }, 150);
    }

    function closeModal() {
        modal.classList.remove('show');
    }

    document.getElementById('startGameBtn')
        .addEventListener('click', openModal);

    document.getElementById('modalClose')
        .addEventListener('click', closeModal);

    modal.addEventListener('click', function (e) {
        if (e.target === modal) closeModal();
    });

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') closeModal();
    });

    function submitName() {
        var name = nameInput.value.trim();

        if (!name) {
            nameInput.focus();
            nameInput.style.borderColor = '#e03535';
            return;
        }

        continueBtn.disabled = true;
        nameError.textContent = '';

        api('/api/players', {
            method: 'POST',
            body: { name: name }
        })
            .then(function (data) {
                player = data.player;

                remember();
                closeModal();
                adoptSession(data.session);

                go('game');
            })
            .catch(function (err) {
                nameError.textContent = err.status
                    ? err.message
                    : 'Cannot reach the game server. Check that the backend is running.';
            })
            .then(function () {
                continueBtn.disabled = false;
            });
    }

    continueBtn.addEventListener('click', submitName);

    nameInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') submitName();
    });

    nameInput.addEventListener('input', function () {
        nameInput.style.borderColor = '';
    });

    /* --------------------------------------------------
       SCOREBOARD AND TIMER
    -------------------------------------------------- */

    var timerEl = document.getElementById('timer');
    var timerNum = document.getElementById('timerNum');
    var timerBar = document.getElementById('timerBar');
    var gameBtn = document.getElementById('gameStartBtn');
    var gameMsg = document.getElementById('gameMsg');

    var board = document.getElementById('scoreboard');
    var scoreLabel = document.getElementById('scoreLabel');
    var scoreEl = document.getElementById('scoreValue');
    var hitsEl = document.getElementById('hitsValue');
    var accuracyEl = document.getElementById('accuracyValue');

    var stream = null;
    var ticker = null;
    var endTime = 0;
    var lastRefresh = 0;

    function pad(n) {
        return (n < 10 ? '0' : '') + n;
    }

    function showTime(msLeft, totalMs) {
        var secs = Math.ceil(msLeft / 1000);

        timerNum.textContent =
            pad(Math.floor(secs / 60)) + ':' + pad(secs % 60);

        timerBar.style.width =
            Math.max(0, Math.min(1, msLeft / totalMs)) * 100 + '%';

        timerEl.classList.toggle('low', secs <= 10 && secs > 0);
    }

    function render(s) {
        var changed = scoreEl.textContent !== String(s.totalScore);

        scoreEl.textContent = s.totalScore;
        hitsEl.textContent = s.totalHits;

        accuracyEl.textContent = s.accuracy === null
            ? '\u2014'
            : s.accuracy + '%';

        accuracyEl.parentNode.title = s.accuracy === null
            ? 'Accuracy needs hardware that can detect missed darts'
            : '';

        document.getElementById('gamePlayer').textContent = s.playerName;

        if (changed && s.status === 'active') {
            scoreEl.classList.remove('pop');
            void scoreEl.offsetWidth;
            scoreEl.classList.add('pop');
        }

        board.classList.toggle('final', s.status === 'completed');

        scoreLabel.textContent = s.status === 'completed'
            ? 'FINAL SCORE'
            : 'TOTAL SCORE';

        endTime = Date.now() + s.remainingMs;

        showTime(s.remainingMs, s.durationSeconds * 1000);

        // Dynamic Wheel Spin Speed & HUD
        var speedVal = s.speedMultiplier || 1.0;
        var speedBonus = s.speedBonusPercent || 0;
        var speedValueEl = document.getElementById('speedValue');
        var speedBonusEl = document.getElementById('speedBonus');
        var speedBadge = document.getElementById('speedBadge');
        var wheelEl = document.getElementById('interactiveWheel');

        if (speedValueEl) {
            speedValueEl.textContent = speedVal.toFixed(1) + 'x';
        }
        if (speedBonusEl) {
            speedBonusEl.textContent = speedBonus > 0 ? '(+' + speedBonus + '%)' : '(BASE)';
            speedBonusEl.classList.toggle('hot', speedBonus > 0);
        }

        if (wheelEl) {
            var pregameCard = document.getElementById('pregameBriefingCard');
        if (pregameCard) {
            if (s.status === 'ready') {
                pregameCard.style.display = 'block';
                if (player && player.playerCode) {
                    loadPregameBriefing(player.playerCode);
                }
            } else {
                pregameCard.style.display = 'none';
            }
        }

        if (s.status === 'active') {
                var duration = Math.max(0.6, 3.5 / speedVal).toFixed(2);
                wheelEl.style.animationDuration = duration + 's';
                wheelEl.classList.add('spinning');
            } else {
                wheelEl.classList.remove('spinning');
            }
        }

        if (changed && s.status === 'active' && speedBadge) {
            speedBadge.classList.remove('boost');
            void speedBadge.offsetWidth;
            speedBadge.classList.add('boost');
        }

        var pregameCard = document.getElementById('pregameBriefingCard');
        if (pregameCard) {
            if (s.status === 'ready') {
                pregameCard.style.display = 'block';
                if (player && player.playerCode) {
                    loadPregameBriefing(player.playerCode);
                }
            } else {
                pregameCard.style.display = 'none';
            }
        }

        if (s.status === 'active') {
            gameBtn.disabled = true;
            gameBtn.innerHTML = 'PLAYING...';

            gameMsg.textContent = s.lastHit
                ? 'TARGET ' + s.lastHit.targetId + '  +' + s.lastHit.points
                : 'THROW!';

            startTicker();

        } else if (s.status === 'completed') {
            stopTicker();

            gameBtn.disabled = false;
            gameBtn.innerHTML =
                '<span class="play">\u21BB</span> PLAY AGAIN';

            gameMsg.textContent = "TIME'S UP!";

        } else {
            stopTicker();

            gameBtn.disabled = false;
            gameBtn.innerHTML =
                '<span class="play">\u25B6</span> START';

            gameMsg.textContent = '';
        }
    }

    function startTicker() {
        if (ticker) return;

        ticker = setInterval(function () {
            if (!session || session.status !== 'active') return;

            var left = Math.max(0, endTime - Date.now());

            showTime(left, session.durationSeconds * 1000);

            if (left === 0 && Date.now() - lastRefresh > 700) {
                refresh();
            }
        }, 100);
    }

    function stopTicker() {
        clearInterval(ticker);
        ticker = null;
    }

    function applyState(s) {
        if (!session || !s || s.sessionCode !== session.sessionCode) {
            return;
        }

        if (s.serverTime < session.serverTime) return;

        session = s;
        render(s);

        if (s.status === 'completed') {
            closeStream();
            loadLeaderboard();
            loadPlayerStats();
            loadAiGameAnalytics(s.sessionCode);
        }
    }

    function refresh() {
        if (!session) return Promise.resolve();

        lastRefresh = Date.now();

        return api(
            '/api/sessions/' + encodeURIComponent(session.sessionCode)
        )
            .then(applyState)
            .catch(function () {});
    }

    /* Server-Sent Events */
    function openStream(code) {
        closeStream();

        if (!window.EventSource) return;

        stream = new EventSource(
            API_BASE + '/api/sessions/' + encodeURIComponent(code) + '/stream'
        );

        stream.onmessage = function (e) {
            try {
                applyState(JSON.parse(e.data));
            } catch (err) {}
        };
    }

    function closeStream() {
        if (stream) {
            stream.close();
            stream = null;
        }
    }

    /* Refresh safety net (1s while active so ESP32 Supabase hits render promptly) */
    setInterval(function () {
        if (session && session.status === 'active') refresh();
    }, 1000);

    function adoptSession(s) {
        closeStream();

        session = s;
        lastPregameCode = null;

        remember();
        render(s);

        if (s.status !== 'completed') {
            openStream(s.sessionCode);
        }
    }

    /* --------------------------------------------------
       START GAME AND PLAY AGAIN
    -------------------------------------------------- */

    gameBtn.addEventListener('click', function () {
        if (!session || !player) return;

        gameBtn.disabled = true;
        gameMsg.textContent = '';
        var aiCard = document.getElementById('aiGameAnalyticsCard');
        if (aiCard) aiCard.style.display = 'none';

        var ready = session.status === 'completed'
            ? api('/api/sessions', {
                method: 'POST',
                body: { playerCode: player.playerCode }
            }).then(function (s) {
                adoptSession(s);
                return s;
            })
            : Promise.resolve(session);

        ready
            .then(function (s) {
                return api(
                    '/api/sessions/' +
                    encodeURIComponent(s.sessionCode) +
                    '/start',
                    { method: 'POST' }
                );
            })
            .then(function (s) {
                applyState(s);
            })
            .catch(function (err) {
                gameMsg.textContent = err.code === 'board_busy'
                    ? 'BOARD IN USE \u2014 TRY AGAIN SOON'
                    : (
                        err.status
                            ? err.message.toUpperCase()
                            : 'CANNOT REACH THE SERVER'
                    );

                gameBtn.disabled = false;
            });
    });

    /* --------------------------------------------------
       REMEMBER PLAYER AND SESSION
    -------------------------------------------------- */

    function remember() {
        try {
            if (player && session) {
                sessionStorage.setItem(
                    'wow',
                    JSON.stringify({
                        player: player,
                        sessionCode: session.sessionCode
                    })
                );
            }
        } catch (e) {}
    }

    function forget() {
        try {
            sessionStorage.removeItem('wow');
        } catch (e) {}
    }

    function resume(wantGame) {
        var data = null;

        try {
            data = JSON.parse(
                sessionStorage.getItem('wow') || 'null'
            );
        } catch (e) {}

        if (!data || !data.player || !data.sessionCode) return;

        api('/api/sessions/' + encodeURIComponent(data.sessionCode))
            .then(function (s) {
                player = data.player;

                adoptSession(s);

                if (s.status === 'active' || wantGame) {
                    go('game');
                }
            })
            .catch(function () {
                forget();
            });
    }

    /* --------------------------------------------------
       PLAYER STATISTICS
    -------------------------------------------------- */

    var statTotalScore = document.getElementById('statTotalScore');
    var statGamesPlayed = document.getElementById('statGamesPlayed');
    var statHighestScore = document.getElementById('statHighestScore');
    var statAverageScore = document.getElementById('statAverageScore');
    var statTotalHits = document.getElementById('statTotalHits');
    var statAccuracy = document.getElementById('statAccuracy');
    var statsMessage = document.getElementById('statsMessage');

    function resetPlayerStats(message) {
        statTotalScore.textContent = '0';
        statGamesPlayed.textContent = '0';
        statHighestScore.textContent = '0';
        statAverageScore.textContent = '0';
        statTotalHits.textContent = '0';
        statAccuracy.textContent = '\u2014';

        statsMessage.textContent = message || '';
    }

    function renderPlayerStats(data) {
        statTotalScore.textContent = data.totalScore;
        statGamesPlayed.textContent = data.gamesPlayed;
        statHighestScore.textContent = data.highestScore;
        statAverageScore.textContent = data.averageScore;
        statTotalHits.textContent = data.totalHits;

        statAccuracy.textContent = data.accuracy === null
            ? '\u2014'
            : data.accuracy + '%';

        statsMessage.textContent =
            'Statistics for ' + data.name +
            '. Based on completed games.';
    }

    function loadPlayerStats() {
        if (!player) {
            resetPlayerStats(
                'Register or play a game to see your personal statistics.'
            );
            return Promise.resolve();
        }

        statsMessage.textContent = 'Loading your statistics...';

        return api(
            '/api/players/' +
            encodeURIComponent(player.playerCode) +
            '/stats'
        )
            .then(function (data) {
                renderPlayerStats(data);
                loadAiCareerAnalytics(player.playerCode);
            })
            .catch(function (err) {
                statsMessage.textContent =
                    'Could not load player statistics: ' + err.message;
            });
    }

    /* --------------------------------------------------
       GROQ AI ANALYTICS
    -------------------------------------------------- */

    function loadAiGameAnalytics(code) {
        var card = document.getElementById('aiGameAnalyticsCard');
        if (!card) return;

        card.style.display = 'block';
        document.getElementById('aiRating').textContent = '...';
        document.getElementById('aiTitle').textContent = 'Analyzing Game...';
        document.getElementById('aiSummary').textContent = 'Groq AI is evaluating your telemetry, pace, and speed adaptation...';
        document.getElementById('aiSpeedAnalysis').textContent = 'Analyzing wheel acceleration...';
        document.getElementById('aiAccuracyAnalysis').textContent = 'Calculating precision...';
        document.getElementById('aiPaceAnalysis').textContent = 'Analyzing hit intervals...';
        document.getElementById('aiStrengthsList').innerHTML = '<li>Evaluating strengths...</li>';
        document.getElementById('aiImprovementsList').innerHTML = '<li>Evaluating improvement areas...</li>';
        document.getElementById('aiCoachTip').textContent = 'Consulting AI coach...';

        api('/api/sessions/' + encodeURIComponent(code) + '/ai-analysis')
            .then(function (ai) {
                document.getElementById('aiRating').textContent = ai.rating || 'A';
                document.getElementById('aiTitle').textContent = ai.title || 'Game Analysis';
                document.getElementById('aiSummary').textContent = ai.summary || '';
                document.getElementById('aiSpeedAnalysis').textContent = ai.speedAnalysis || '-';
                document.getElementById('aiAccuracyAnalysis').textContent = ai.accuracyAnalysis || '-';
                document.getElementById('aiPaceAnalysis').textContent = ai.paceAnalysis || '-';

                var strengthsEl = document.getElementById('aiStrengthsList');
                strengthsEl.innerHTML = '';
                (ai.strengths || []).forEach(function (str) {
                    var li = document.createElement('li');
                    li.textContent = str;
                    strengthsEl.appendChild(li);
                });

                var tipsEl = document.getElementById('aiImprovementsList');
                tipsEl.innerHTML = '';
                (ai.improvements || []).forEach(function (imp) {
                    var li = document.createElement('li');
                    li.textContent = imp;
                    tipsEl.appendChild(li);
                });

                document.getElementById('aiCoachTip').textContent = ai.coachTip || 'Keep aiming high!';
            })
            .catch(function (err) {
                document.getElementById('aiSummary').textContent = 'AI analysis unavailable: ' + (err.message || 'Server error');
            });
    }

    function loadAiCareerAnalytics(playerCode) {
        var archetypeEl = document.getElementById('aiCareerArchetype');
        var textEl = document.getElementById('aiCareerText');
        var focusWrap = document.getElementById('aiCareerFocusWrap');
        var focusEl = document.getElementById('aiCareerFocus');
        if (!archetypeEl || !textEl) return;

        api('/api/players/' + encodeURIComponent(playerCode) + '/ai-analysis')
            .then(function (data) {
                archetypeEl.textContent = (data.careerArchetype || 'CONTENDER').toUpperCase();
                textEl.textContent = data.overallAssessment || '';
                if (data.coachingFocus && focusWrap && focusEl) {
                    focusWrap.style.display = 'block';
                    focusEl.textContent = data.coachingFocus;
                }
            })
            .catch(function () {});
    }

    /* --------------------------------------------------
       LEADERBOARD
    -------------------------------------------------- */

    var lbBody = document.getElementById('leaderboardBody');
    var lbNote = document.getElementById('leaderboardNote');

    function renderLeaderboard(rows) {
        lbBody.innerHTML = '';

        if (!rows.length) {
            var empty = document.createElement('tr');
            var td = document.createElement('td');

            td.colSpan = 4;
            td.className = 'lb-empty';
            td.textContent =
                'No completed games yet. Be the first on the board!';

            empty.appendChild(td);
            lbBody.appendChild(empty);

            return;
        }

        rows.forEach(function (p, i) {
            p.rank = (
                i > 0 && p.bestScore === rows[i - 1].bestScore
            )
                ? rows[i - 1].rank
                : i + 1;

            var isYou = !!player &&
                p.playerCode === player.playerCode;

            var tr = document.createElement('tr');

            if (p.rank <= 3) {
                tr.className = 'rank-' + p.rank;
            }

            if (isYou) {
                tr.classList.add('you');
            }

            var tdRank = document.createElement('td');
            var badge = document.createElement('span');

            badge.className = 'lb-rank';
            badge.textContent = p.rank === 1 ? '\u265B' : p.rank;

            tdRank.appendChild(badge);

            var tdName = document.createElement('td');
            tdName.textContent = p.name;

            if (isYou) {
                var tag = document.createElement('span');

                tag.className = 'lb-you';
                tag.textContent = 'YOU';

                tdName.appendChild(tag);
            }

            var tdTier = document.createElement('td');
            var tierBadge = document.createElement('span');
            var tierName = (p.tier || 'C-TIER').toUpperCase();
            tierBadge.className = 'lb-tier-badge ' + (
                tierName.indexOf('S') !== -1 ? 'tier-s' :
                tierName.indexOf('A') !== -1 ? 'tier-a' :
                tierName.indexOf('B') !== -1 ? 'tier-b' : 'tier-c'
            );
            tierBadge.textContent = tierName;
            tdTier.appendChild(tierBadge);

            var tdScore = document.createElement('td');
            tdScore.textContent = p.bestScore;

            tr.appendChild(tdRank);
            tr.appendChild(tdName);
            tr.appendChild(tdTier);
            tr.appendChild(tdScore);

            lbBody.appendChild(tr);
        });
    }

    function loadLeaderboard() {
        loadLeaderboardAiAnalysis();

        return api('/api/leaderboard?limit=10')
            .then(function (data) {
                renderLeaderboard(data.players || []);

                lbNote.textContent =
                    'Best score per player from completed games, highest first.';
            })
            .catch(function (err) {
                lbNote.textContent = err && err.status === 503 && err.message
                    ? err.message
                    : 'Leaderboard unavailable: cannot reach the game server.';
            });
    }

    function loadLeaderboardAiAnalysis() {
        var diffBadge = document.getElementById('lbDifficultyBadge');
        var summaryEl = document.getElementById('lbAiSummary');
        var podiumEl = document.getElementById('lbPodiumScore');
        var spreadEl = document.getElementById('lbTierSpread');
        var tipEl = document.getElementById('lbClimbingTip');

        if (!diffBadge) return;

        api('/api/leaderboard/ai-analysis')
            .then(function (data) {
                diffBadge.textContent = data.difficultyRating || 'COMPETITIVE';
                summaryEl.textContent = data.competitionSummary || '';
                podiumEl.textContent = (data.podiumScore || 0) + ' PTS';
                spreadEl.textContent = data.tierSpread || '—';
                tipEl.textContent = data.climbingTip || 'Score consistently to climb the tiers.';
            })
            .catch(function () {});
    }

    var lastPregameCode = null;
    function loadPregameBriefing(playerCode) {
        if (lastPregameCode === playerCode) return;
        lastPregameCode = playerCode;

        api('/api/players/' + encodeURIComponent(playerCode) + '/pre-game-analysis')
            .then(function (data) {
                var tierEl = document.getElementById('pregameProjectedTier');
                var goalEl = document.getElementById('pregameTargetGoal');
                var textEl = document.getElementById('pregameTacticalBriefing');
                var stratEl = document.getElementById('pregameSpeedStrategy');

                if (tierEl) tierEl.textContent = data.projectedTier || 'TARGET: A-TIER';
                if (goalEl) goalEl.textContent = data.targetGoal || 'Aim for Peak Performance';
                if (textEl) textEl.textContent = data.tacticalBriefing || '';
                if (stratEl) stratEl.textContent = data.speedManagementStrategy || '';
            })
            .catch(function () {});
    }

    /* --------------------------------------------------
       LEADERBOARD AI PROMPT ORACLE
    -------------------------------------------------- */
    var promptForm = document.getElementById('lbPromptForm');
    var promptInput = document.getElementById('lbPromptInput');
    var promptBtn = document.getElementById('lbPromptSubmitBtn');
    var oracleBox = document.getElementById('lbOracleResponse');
    var oracleText = document.getElementById('lbOracleText');

    function askLeaderboardOracle(query) {
        var q = (query || (promptInput && promptInput.value) || '').trim();
        if (!q || !promptBtn || !oracleBox || !oracleText) return;

        if (promptInput) promptInput.value = q;
        promptBtn.disabled = true;
        oracleBox.style.display = 'block';
        oracleText.textContent = 'Kinukwenta sa database ng Wheels of Wins...';

        api('/api/leaderboard/ask', {
            method: 'POST',
            body: { prompt: q }
        })
            .then(function (res) {
                oracleText.textContent = res.answer || 'Walang tugon mula sa Oracle.';
            })
            .catch(function (err) {
                oracleText.textContent = 'Error: ' + (err.message || 'Hindi maabot ang server.');
            })
            .then(function () {
                promptBtn.disabled = false;
            });
    }

    if (promptForm) {
        promptForm.addEventListener('submit', function (e) {
            e.preventDefault();
            askLeaderboardOracle();
        });
    }

    document.querySelectorAll('.prompt-chip').forEach(function (btn) {
        btn.addEventListener('click', function () {
            var q = btn.dataset.q;
            if (q) {
                askLeaderboardOracle(q);
            }
        });
    });

    /* --------------------------------------------------
       PAGE NAVIGATION
    -------------------------------------------------- */

    function show(name) {
        if (views.indexOf(name) === -1) {
            name = 'home';
        }

        if (name === 'game' && !player) {
            name = 'home';
            openModal();
        }

        if (name === 'dashboard') {
            loadLeaderboard();
            loadPlayerStats();
        }

        views.forEach(function (v) {
            document.getElementById('view-' + v)
                .classList.toggle('show', v === name);
        });

        links.forEach(function (a) {
            var on = a.dataset.view === (
                name === 'game' ? 'home' : name
            );

            a.classList.toggle('active', on);

            if (on) {
                a.setAttribute('aria-current', 'page');
            } else {
                a.removeAttribute('aria-current');
            }
        });

        window.scrollTo(0, 0);

        return name;
    }

    function go(name) {
        name = show(name);

        try {
            history.replaceState(null, '', '#' + name);
        } catch (e) {}
    }

    /* Sidebar and logo navigation */
    document.querySelectorAll('.nav a, .logo').forEach(function (a) {
        a.addEventListener('click', function (e) {
            e.preventDefault();

            go(a.getAttribute('href').replace('#', ''));
        });
    });

    window.addEventListener('hashchange', function () {
        show(location.hash.replace('#', ''));
    });

    /* Initial page */
    var initial = location.hash.replace('#', '');

    show(initial === 'game' ? 'home' : initial);

    resume(initial === 'game');

    /* --------------------------------------------------
       ESP32 DUAL-BOARD CONNECTION & HARDWARE CONTROLS
    -------------------------------------------------- */
    var sidebarEsp = document.getElementById('sidebarEspStatus');
    var sidebarB1Row = document.getElementById('sidebarB1Row');
    var sidebarB1Label = document.getElementById('sidebarB1Label');
    var sidebarB2Row = document.getElementById('sidebarB2Row');
    var sidebarB2Label = document.getElementById('sidebarB2Label');

    var homeEsp = document.getElementById('homeEspStatus');
    var homeEspText = document.getElementById('homeEspText');
    var homeMotor = document.getElementById('homeMotorStatus');
    var homeMotorText = document.getElementById('homeMotorText');

    var gameHwStrip = document.getElementById('gameHwStrip');
    var gameB1Pill = document.getElementById('gameB1Pill');
    var gameEspText = document.getElementById('gameEspStatusText');
    var gameB2Pill = document.getElementById('gameB2Pill');
    var gameB2Text = document.getElementById('gameB2StatusText');

    var gameMotorState = document.getElementById('gameMotorState');
    var gameMotorPwm = document.getElementById('gameMotorPwm');
    var gameMotorDir = document.getElementById('gameMotorDir');

    var motorStartBtn = document.getElementById('motorStartBtn');
    var motorStopBtn = document.getElementById('motorStopBtn');
    var motorRevBtn = document.getElementById('motorRevBtn');
    var motorPwmSlider = document.getElementById('motorPwmSlider');
    var motorSliderVal = document.getElementById('motorSliderVal');
    var testBuzzerBtn = document.getElementById('testBuzzerBtn');
    var hwResetBtn = document.getElementById('hwResetBtn');

    var currentMotorReverse = false;
    var sliderDragging = false;

    function toggleOnlineClass(el, isOn) {
        if (!el) return;
        el.classList.toggle('online', !!isOn);
        el.classList.toggle('offline', !isOn);
    }

    function renderHardwareTelemetry(t) {
        if (!t) return;
        var b1 = t.board1 || {
            deviceId: t.deviceId || 'esp32-devkit-1',
            online: t.fsrOnline !== undefined ? t.fsrOnline : t.online,
            fsrValues: t.fsrValues,
            activeZone: t.activeZone
        };
        var b2 = t.board2 || {
            deviceId: t.motorDeviceId || 'esp32-devkit-2',
            online: t.motorOnline !== undefined ? t.motorOnline : false,
            motorRunning: t.motorRunning,
            motorPwm: t.motorPwm,
            motorReverse: t.motorReverse
        };

        var b1On = !!b1.online;
        var b2On = !!b2.online;
        currentMotorReverse = !!b2.motorReverse;

        toggleOnlineClass(sidebarEsp, b1On || b2On);
        toggleOnlineClass(sidebarB1Row, b1On);
        toggleOnlineClass(sidebarB2Row, b2On);
        if (sidebarB1Label) sidebarB1Label.textContent = b1On ? 'B1 FSR: ONLINE' : 'B1 FSR: OFFLINE';
        if (sidebarB2Label) sidebarB2Label.textContent = b2On ? 'B2 MOTOR: ONLINE' : 'B2 MOTOR: OFFLINE';

        toggleOnlineClass(homeEsp, b1On);
        if (homeEspText) {
            homeEspText.textContent = b1On
                ? 'B1 FSR ONLINE (' + b1.deviceId + ')'
                : 'B1 FSR OFFLINE (' + b1.deviceId + ')';
        }
        toggleOnlineClass(homeMotor, b2On);
        if (homeMotorText) {
            homeMotorText.textContent = b2On
                ? 'B2 MOTOR ONLINE (' + b2.deviceId + ')'
                : 'B2 MOTOR OFFLINE (' + b2.deviceId + ')';
        }

        toggleOnlineClass(gameHwStrip, b1On || b2On);
        toggleOnlineClass(gameB1Pill, b1On);
        toggleOnlineClass(gameB2Pill, b2On);
        if (gameEspText) gameEspText.textContent = b1On ? 'B1 FSR: ONLINE' : 'B1 FSR: OFFLINE';
        if (gameB2Text) gameB2Text.textContent = b2On ? 'B2 MOTOR: ONLINE' : 'B2 MOTOR: OFFLINE';

        var pwm = Number(b2.motorPwm) || 0;
        if (gameMotorState) gameMotorState.textContent = b2.motorRunning ? 'SPINNING' : 'OFF';
        if (gameMotorPwm) gameMotorPwm.textContent = pwm;
        if (gameMotorDir) gameMotorDir.textContent = currentMotorReverse ? 'REV' : 'FWD';

        if (motorRevBtn) {
            motorRevBtn.textContent = currentMotorReverse ? '\u21C4 REV: ON' : '\u21C4 REV: OFF';
            motorRevBtn.classList.toggle('active', currentMotorReverse);
        }

        if (!sliderDragging && motorPwmSlider && motorSliderVal) {
            motorPwmSlider.value = pwm;
            motorSliderVal.textContent = pwm;
        }

        var fsr = Array.isArray(b1.fsrValues) ? b1.fsrValues : [0, 0, 0, 0, 0];
        for (var i = 1; i <= 5; i++) {
            var valEl = document.getElementById('fsrVal' + i);
            if (valEl) {
                valEl.textContent = fsr[i - 1] !== undefined ? fsr[i - 1] : 0;
                if (valEl.parentNode) {
                    valEl.parentNode.classList.toggle('hit', Number(b1.activeZone) === i);
                }
            }
        }
    }

    function sendHwCommand(payload, btn) {
        if (btn) btn.disabled = true;
        return api('/api/device/command', {
            method: 'POST',
            body: payload
        })
            .then(function (data) {
                renderHardwareTelemetry(data);
            })
            .catch(function () {})
            .then(function () {
                if (btn) setTimeout(function () { btn.disabled = false; }, 350);
            });
    }

    function pollHardwareTelemetry() {
        api('/api/device/telemetry')
            .then(renderHardwareTelemetry)
            .catch(function () {
                renderHardwareTelemetry({
                    board1: { deviceId: 'esp32-devkit-1', online: false, fsrValues: [0, 0, 0, 0, 0], activeZone: 0 },
                    board2: { deviceId: 'esp32-devkit-2', online: false, motorRunning: false, motorPwm: 0, motorReverse: false }
                });
            });
    }

    if (motorStartBtn) {
        motorStartBtn.addEventListener('click', function () {
            var p = motorPwmSlider ? Number(motorPwmSlider.value) || 150 : 150;
            sendHwCommand({ action: 'start', pwm: p > 0 ? p : 150 }, motorStartBtn);
        });
    }

    if (motorStopBtn) {
        motorStopBtn.addEventListener('click', function () {
            sendHwCommand({ action: 'stop' }, motorStopBtn);
        });
    }

    if (motorRevBtn) {
        motorRevBtn.addEventListener('click', function () {
            sendHwCommand({ action: 'reverse', reverse: !currentMotorReverse }, motorRevBtn);
        });
    }

    if (motorPwmSlider && motorSliderVal) {
        motorPwmSlider.addEventListener('mousedown', function () { sliderDragging = true; });
        motorPwmSlider.addEventListener('touchstart', function () { sliderDragging = true; });
        motorPwmSlider.addEventListener('input', function () {
            motorSliderVal.textContent = motorPwmSlider.value;
        });
        motorPwmSlider.addEventListener('change', function () {
            sliderDragging = false;
            sendHwCommand({ action: 'pwm', pwm: Number(motorPwmSlider.value) });
        });
    }

    if (testBuzzerBtn) {
        testBuzzerBtn.addEventListener('click', function () {
            sendHwCommand({ action: 'buzz' }, testBuzzerBtn);
        });
    }

    if (hwResetBtn) {
        hwResetBtn.addEventListener('click', function () {
            sendHwCommand({ action: 'reset' }, hwResetBtn);
        });
    }

    pollHardwareTelemetry();
    setInterval(pollHardwareTelemetry, 2000);

    /* --------------------------------------------------
       CURTAIN ANIMATION (ON LOAD / RELOAD)
    -------------------------------------------------- */
    var curtain = document.getElementById('curtainOverlay');
    if (curtain) {
        // Dramatic opening after page resources settle
        var triggerOpen = function () {
            setTimeout(function () {
                curtain.classList.add('curtain-open');
            }, 300);

            setTimeout(function () {
                curtain.classList.add('curtain-closed-done');
            }, 1650);
        };

        if (document.readyState === 'complete') {
            triggerOpen();
        } else {
            window.addEventListener('load', triggerOpen);
        }

        // When user initiates reload or page departure, close curtain smoothly
        window.addEventListener('beforeunload', function () {
            curtain.classList.remove('curtain-closed-done', 'curtain-open');
        });
    }

})();
