import io, sys

def patch(path, pairs):
    s = open(path).read()
    for old, new in pairs:
        if old not in s:
            print(f"MISS in {path}: {old[:60]!r}")
            continue
        s = s.replace(old, new, 1)
    open(path, 'w').write(s)

# ---------- topbar ----------
patch('/tmp/fpl/templates/_topbar.html', [
    ('''    <a href="{{ url_for('players') }}">Players</a>''',
     '''    <a href="{{ url_for('players') }}">{{ t('nav.players', 'Players') }}</a>'''),
    ('''    <a href="{{ url_for('my_team') }}{% if team_id %}?team_id={{ team_id }}{% endif %}">My Team</a>''',
     '''    <a href="{{ url_for('my_team') }}{% if team_id %}?team_id={{ team_id }}{% endif %}">{{ t('nav.myteam', 'My Team') }}</a>'''),
    ('''    <a href="{{ url_for('press_room') }}">Press Room</a>''',
     '''    <a href="{{ url_for('press_room') }}">{{ t('nav.press', 'Press Room') }}</a>'''),
    ('''    <a href="/leagues{% if team_id %}?team_id={{ team_id }}{% endif %}">Leagues</a>''',
     '''    <a href="/leagues{% if team_id %}?team_id={{ team_id }}{% endif %}">{{ t('nav.leagues', 'Leagues') }}</a>'''),
    ('''    <a href="/live{% if team_id %}?team_id={{ team_id }}{% endif %}">Live</a>''',
     '''    <a href="/live{% if team_id %}?team_id={{ team_id }}{% endif %}">{{ t('nav.live', 'Live') }}</a>'''),
    ('''    <a href="/catchup{% if team_id %}?team_id={{ team_id }}{% endif %}">Catch-up</a>''',
     '''    <a href="/catchup{% if team_id %}?team_id={{ team_id }}{% endif %}">{{ t('nav.catchup', 'Catch-up') }}</a>'''),
    ('''    <a href="/insights{% if team_id %}?team_id={{ team_id }}{% endif %}">Insights</a>''',
     '''    <a href="/insights{% if team_id %}?team_id={{ team_id }}{% endif %}">{{ t('nav.insights', 'Insights') }}</a>
    <a class="topbar-lang" href="{{ lang_switch_url }}">{{ lang_switch_label }}</a>'''),
    ('''    <a href="{{ url_for('expert_hub') }}">Expert Hub</a>''',
     '''    <a href="{{ url_for('expert_hub') }}">{{ t('nav.experts', 'Expert Hub') }}</a>'''),
])

# ---------- leagues ----------
patch('/tmp/fpl/templates/leagues.html', [
    ('<html lang="en">', '<html lang="{{ lang }}" dir="{{ dir }}">'),
    ('<div class="eyebrow">MINI-LEAGUES</div>', '<div class="eyebrow">{{ t(\'leagues.eyebrow\', \'MINI-LEAGUES\') }}</div>'),
    ('<h1>Your leagues</h1>', '<h1>{{ t(\'leagues.title\', \'Your leagues\') }}</h1>'),
    ('<p class="page-intro">Your rank in every mini-league, the gap to the top, and the teams right around you.</p>',
     '<p class="page-intro">{{ t(\'leagues.intro\', \'Your rank in every mini-league, the gap to the top, and the teams right around you.\') }}</p>'),
    ('<strong>Leagues unavailable</strong>', '<strong>{{ t(\'leagues.unavailable\', \'Leagues unavailable\') }}</strong>'),
    ('<p class="chip-intro">Open My Team once with your FPL Team ID, then come back here.</p>',
     '<p class="chip-intro">{{ t(\'common.enter_team\', \'Open My Team once with your FPL Team ID, then come back here.\') }}</p>'),
    ('<p class="chip-intro">No mini-leagues found for this team. Global leagues are skipped on purpose.</p>',
     '<p class="chip-intro">{{ t(\'leagues.empty\', \'No mini-leagues found for this team. Global leagues are skipped on purpose.\') }}</p>'),
    ('<div class="eyebrow">MINI-LEAGUE</div>', '<div class="eyebrow">{{ t(\'live.minileague\', \'MINI-LEAGUE\') }}</div>'),
    ('{% if league.rank %}#{{ league.rank }} of {{ league.rank_count }}{% else %}not in this league{% endif %}',
     '{% if league.rank %}#{{ league.rank }} {{ t(\'leagues.rank_of\', \'of\') }} {{ league.rank_count }}{% else %}{{ t(\'leagues.not_in\', \'not in this league\') }}{% endif %}'),
    ('<p class="chip-intro">{{ league.total }} points, {{ league.gap_to_leader }} behind the leader ({{ league.leader_total }}). Tap a team name to scout them.</p>',
     '<p class="chip-intro">{{ league.total }} {{ t(\'leagues.pts\', \'points\') }}, {{ league.gap_to_leader }} {{ t(\'catchup.behind\', \'behind\') }} ({{ league.leader_total }}). {{ t(\'leagues.tap\', \'Tap a team name to scout them.\') }}</p>'),
    ('<div class="league-row league-head"><span>#</span><span>Team</span><span>Manager</span><span>Pts</span><span>Gap</span><span>GW</span></div>',
     '<div class="league-row league-head"><span>#</span><span>{{ t(\'leagues.team\', \'Team\') }}</span><span>{{ t(\'leagues.manager\', \'Manager\') }}</span><span>{{ t(\'leagues.pts\', \'Pts\') }}</span><span>{{ t(\'leagues.gap\', \'Gap\') }}</span><span>GW</span></div>'),
    ('<span><strong>You</strong></span>', '<span><strong>{{ t(\'leagues.you\', \'You\') }}</strong></span>'),
])

# ---------- rival ----------
patch('/tmp/fpl/templates/rival.html', [
    ('<html lang="en">', '<html lang="{{ lang }}" dir="{{ dir }}">'),
    ('<div class="eyebrow">RIVAL SCOUT</div>', '<div class="eyebrow">{{ t(\'rival.eyebrow\', \'RIVAL SCOUT\') }}</div>'),
    ('<strong>Team unavailable</strong>', '<strong>{{ t(\'rival.unavailable\', \'Team unavailable\') }}</strong>'),
    ('<p class="chip-intro">Open My Team once with your FPL Team ID to see the players you share and the ones only one of you owns.</p>',
     '<p class="chip-intro">{{ t(\'rival.need_team\', \'Open My Team once with your FPL Team ID to see the players you share and the ones only one of you owns.\') }}</p>'),
    ('<div class="eyebrow">THIS GAMEWEEK</div><h2>Their calls</h2>',
     '<div class="eyebrow">{{ t(\'rival.this_gw\', \'THIS GAMEWEEK\') }}</div><h2>{{ t(\'rival.their_calls\', \'Their calls\') }}</h2>'),
    ('<strong>Captain:</strong>', '<strong>{{ t(\'rival.captain\', \'Captain\') }}:</strong>'),
    ('<strong>Chip played:</strong>', '<strong>{{ t(\'rival.chip\', \'Chip played\') }}:</strong>'),
    ('<strong>Gameweek points:</strong>', '<strong>{{ t(\'rival.gw_points\', \'Gameweek points\') }}:</strong>'),
    ('<div class="eyebrow">SQUAD</div><h2>Their 15</h2>',
     '<div class="eyebrow">{{ t(\'rival.squad\', \'SQUAD\') }}</div><h2>{{ t(\'rival.their_15\', \'Their 15\') }}</h2>'),
    ('<div class="eyebrow">DIFFERENTIALS</div><h2>Where you differ</h2>',
     '<div class="eyebrow">{{ t(\'rival.differentials\', \'DIFFERENTIALS\') }}</div><h2>{{ t(\'rival.differentials\', \'Where you differ\') }}</h2>'),
    ('<h3 class="split-title">They own, you don\'t</h3>', '<h3 class="split-title">{{ t(\'rival.they_own\', \'They own, you don\\\'t\') }}</h3>'),
    ('<h3 class="split-title">You own, they don\'t</h3>', '<h3 class="split-title">{{ t(\'rival.you_own\', \'You own, they don\\\'t\') }}</h3>'),
    ('<p class="muted">Same 15 as you.</p>', '<p class="muted">{{ t(\'rival.same\', \'Same 15 as you.\') }}</p>'),
    ('<div class="eyebrow">MOVES</div><h2>Their latest transfers</h2>',
     '<div class="eyebrow">{{ t(\'rival.moves\', \'MOVES\') }}</div><h2>{{ t(\'rival.latest\', \'Their latest transfers\') }}</h2>'),
    ('<strong>{{ transfer.player_in }}</strong> in, {{ transfer.player_out }} out',
     '<strong>{{ transfer.player_in }}</strong> {{ t(\'rival.in\', \'in\') }}, {{ transfer.player_out }} {{ t(\'rival.out\', \'out\') }}'),
    ('>Back to your leagues<', '>{{ t(\'common.back_leagues\', \'Back to your leagues\') }}<'),
])

# ---------- live ----------
patch('/tmp/fpl/templates/live.html', [
    ('<html lang="en">', '<html lang="{{ lang }}" dir="{{ dir }}">'),
    ('<div class="eyebrow">{% if is_live %}LIVE NOW{% else %}LAST GAMEWEEK{% endif %}</div>',
     '<div class="eyebrow">{% if is_live %}{{ t(\'live.eyebrow_live\', \'LIVE NOW\') }}{% else %}{{ t(\'live.eyebrow_last\', \'LAST GAMEWEEK\') }}{% endif %}</div>'),
    ('<h1>Gameweek {{ gameweek }}</h1>', '<h1>{{ t(\'live.title\', \'Gameweek\') }} {{ gameweek }}</h1>'),
    ('{% if is_live %}Points update as the matches are played.{% else %}This gameweek is finished, so these are the final numbers.{% endif %}',
     '{% if is_live %}{{ t(\'live.intro_live\', \'Points update as the matches are played.\') }}{% else %}{{ t(\'live.intro_last\', \'This gameweek is finished, so these are the final numbers.\') }}{% endif %}'),
    ('Projections use each player\'s season average and are a running estimate, not a promise.',
     '{{ t(\'live.projection_note\', \'Projections use the season average and are a running estimate, not a promise.\') }}'),
    ('<strong>Live scores unavailable</strong>', '<strong>{{ t(\'live.unavailable\', \'Live scores unavailable\') }}</strong>'),
    ('<p class="chip-intro">Open My Team once with your FPL Team ID, then come back here.</p>',
     '<p class="chip-intro">{{ t(\'common.enter_team\', \'Open My Team once with your FPL Team ID, then come back here.\') }}</p>'),
    ('<div class="eyebrow">YOUR TEAM</div>', '<div class="eyebrow">{{ t(\'live.your_team\', \'YOUR TEAM\') }}</div>'),
    ('<h2>{{ me.total }} points</h2>', '<h2>{{ me.total }} {{ t(\'live.points\', \'points\') }}</h2>'),
    ('<span class="chip-basis">projected {{ me.projected_total }}</span>',
     '<span class="chip-basis">{{ t(\'live.projected\', \'projected\') }} {{ me.projected_total }}</span>'),
    ('<div class="eyebrow">MINI-LEAGUE</div>', '<div class="eyebrow">{{ t(\'live.minileague\', \'MINI-LEAGUE\') }}</div>'),
    ('<span class="chip-basis">{{ table|length }} teams</span>', '<span class="chip-basis">{{ table|length }} {{ t(\'live.teams\', \'teams\') }}</span>'),
    ('<div class="league-row league-head"><span>#</span><span>Team</span><span>Manager</span><span>Pts</span><span>Proj</span><span>vs you</span></div>',
     '<div class="league-row league-head"><span>#</span><span>{{ t(\'leagues.team\', \'Team\') }}</span><span>{{ t(\'leagues.manager\', \'Manager\') }}</span><span>{{ t(\'leagues.pts\', \'Pts\') }}</span><span>{{ t(\'live.projected\', \'Proj\') }}</span><span>{{ t(\'live.vs_you\', \'vs you\') }}</span></div>'),
    ('>Your leagues<', '>{{ t(\'nav.leagues\', \'Your leagues\') }}<'),
])

# ---------- catchup ----------
patch('/tmp/fpl/templates/catchup.html', [
    ('<html lang="en">', '<html lang="{{ lang }}" dir="{{ dir }}">'),
    ('<div class="eyebrow">CATCH-UP PLANNER</div>', '<div class="eyebrow">{{ t(\'catchup.eyebrow\', \'CATCH-UP PLANNER\') }}</div>'),
    ('<h1>Closing the gap</h1>', '<h1>{{ t(\'catchup.title\', \'Closing the gap\') }}</h1>'),
    ('<strong>Planner unavailable</strong>', '<strong>{{ t(\'catchup.unavailable\', \'Planner unavailable\') }}</strong>'),
    ('<p class="chip-intro">Open My Team once with your FPL Team ID, then come back here.</p>',
     '<p class="chip-intro">{{ t(\'common.enter_team\', \'Open My Team once with your FPL Team ID, then come back here.\') }}</p>'),
    ('<div class="eyebrow">MINI-LEAGUE</div>', '<div class="eyebrow">{{ t(\'live.minileague\', \'MINI-LEAGUE\') }}</div>'),
    ('<h3 class="split-title">Differentials worth it, nobody above you owns them</h3>',
     '<h3 class="split-title">{{ t(\'catchup.diffs\', \'Differentials worth it, nobody above you owns them\') }}</h3>'),
    ('<div class="league-row league-head"><span>Pos</span><span>Player</span><span>Team</span><span>Owned</span><span>xP</span><span>Fix</span></div>',
     '<div class="league-row league-head"><span>Pos</span><span>{{ t(\'rival.squad\', \'Player\') }}</span><span>{{ t(\'leagues.team\', \'Team\') }}</span><span>{{ t(\'catchup.owned\', \'Owned\') }}</span><span>xP</span><span>Fix</span></div>'),
    ('<p class="muted">xP is our estimate for the rest of the season from points per game, form and fixtures. It is a shortlist to think about, not a promise.</p>',
     '<p class="muted">{{ t(\'catchup.xp_note\', \'xP is our estimate for the rest of the season from points per game, form and fixtures.\') }}</p>'),
    ('>Your leagues<', '>{{ t(\'nav.leagues\', \'Your leagues\') }}<'),
])

# ---------- insights ----------
patch('/tmp/fpl/templates/insights.html', [
    ('<html lang="en">', '<html lang="{{ lang }}" dir="{{ dir }}">'),
    ('<div class="eyebrow">INSIGHTS</div>', '<div class="eyebrow">{{ t(\'insights.eyebrow\', \'INSIGHTS\') }}</div>'),
    ('<h1>Fixtures, prices, chips</h1>', '<h1>{{ t(\'insights.title\', \'Fixtures, prices, chips\') }}</h1>'),
    ('<strong>Insights unavailable</strong>', '<strong>{{ t(\'insights.unavailable\', \'Insights unavailable\') }}</strong>'),
    ('<div class="eyebrow">FIXTURE TICKER</div><h2>Softest runs first</h2>',
     '<div class="eyebrow">{{ t(\'insights.ticker\', \'FIXTURE TICKER\') }}</div><h2>{{ t(\'insights.softest\', \'Softest runs first\') }}</h2>'),
    ('<p class="chip-intro">Average fixture difficulty over the next six gameweeks, easiest at the top. 2 is soft, 5 is brutal.</p>',
     '<p class="chip-intro">{{ t(\'insights.ticker_note\', \'Average fixture difficulty over the next six gameweeks, easiest at the top.\') }}</p>'),
    ('<div class="ticker-row ticker-head"><span>Team</span><span>Avg difficulty</span><span>Soft games</span></div>',
     '<div class="ticker-row ticker-head"><span>{{ t(\'leagues.team\', \'Team\') }}</span><span>{{ t(\'insights.avg\', \'Avg difficulty\') }}</span><span>{{ t(\'insights.soft_games\', \'Soft games\') }}</span></div>'),
    ('<div class="eyebrow">PRICE WATCH</div><h2>Tonight\'s market</h2>',
     '<div class="eyebrow">{{ t(\'insights.prices\', \'PRICE WATCH\') }}</div><h2>{{ t(\'insights.market\', \'Tonight\\\'s market\') }}</h2>'),
    ('<h3 class="split-title">Likely to rise</h3>', '<h3 class="split-title">{{ t(\'insights.rise\', \'Likely to rise\') }}</h3>'),
    ('<h3 class="split-title">Likely to fall</h3>', '<h3 class="split-title">{{ t(\'insights.fall\', \'Likely to fall\') }}</h3>'),
    ('{% if player.target >= 100 %}should rise tonight{% else %}{{ player.target }}% of the way there{% endif %}',
     '{% if player.target >= 100 %}{{ t(\'insights.should_rise\', \'should rise tonight\') }}{% else %}{{ player.target }}% {{ t(\'insights.way_there\', \'of the way there\') }}{% endif %}'),
    ('{% if player.target >= 100 %}should fall tonight{% else %}{{ player.target }}% of the way there{% endif %}',
     '{% if player.target >= 100 %}{{ t(\'insights.should_fall\', \'should fall tonight\') }}{% else %}{{ player.target }}% {{ t(\'insights.way_there\', \'of the way there\') }}{% endif %}'),
    ('<li class="muted">Nothing close to a rise right now.</li>', '<li class="muted">{{ t(\'insights.nothing_rise\', \'Nothing close to a rise right now.\') }}</li>'),
    ('<li class="muted">Nothing close to a fall right now.</li>', '<li class="muted">{{ t(\'insights.nothing_fall\', \'Nothing close to a fall right now.\') }}</li>'),
    ('<p class="muted">FPL changes prices once a day, so this is a shortlist for tonight, not a live price.</p>',
     '<p class="muted">{{ t(\'insights.price_note\', \'FPL changes prices once a day, so this is a shortlist for tonight.\') }}</p>'),
    ('<div class="eyebrow">CHIPS</div><h2>What you have left</h2>',
     '<div class="eyebrow">{{ t(\'insights.chips\', \'CHIPS\') }}</div><h2>{{ t(\'insights.chips_left\', \'What you have left\') }}</h2>'),
    ('<p class="chip-intro">Open My Team once with your FPL Team ID to see your chips.</p>',
     '<p class="chip-intro">{{ t(\'common.enter_team\', \'Open My Team once with your FPL Team ID to see your chips.\') }}</p>'),
    ('{% if chip.available %}available{% else %}played in GW {{ chip.used_events|join(", ") }}{% endif %}',
     '{% if chip.available %}{{ t(\'insights.available\', \'available\') }}{% else %}{{ t(\'insights.played_gw\', \'played in GW\') }} {{ chip.used_events|join(", ") }}{% endif %}'),
    ('<p class="muted">Chips come back at the season\'s halfway point. The chip planner on My Team says whether to play one this gameweek.</p>',
     '<p class="muted">{{ t(\'insights.chip_note\', \'Chips come back at the season halfway point.\') }}</p>'),
])

print("templates patched")
