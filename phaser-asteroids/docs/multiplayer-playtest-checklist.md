# Four-player co-op beta: playtest checklist

For four people on four separate internet connections, one session of about 45 minutes. Everything here is something a person
can see; none of it needs a console. Print it or keep it open on a second screen.

Before you start, the person running the server checks `https://<server>/health` in a browser: it must say `"ok":true`,
`"modes":["coop"]` and `"maxPlayers":4`. Keep that page open: refresh it after each part and note `tickMs.p99` (should stay under
16) and `roomFaults` (should stay 0).

**Players:** write down who is P1 (host), P2, P3, P4, and for each: device, browser, network (home Wi-Fi, wired, mobile data,
VPN), and rough location. Ask everyone to say out loud what they see; one person keeps notes with the time (so a problem can be
found in the server log).

Mark each line **OK**, **PROBLEM** (write what happened) or **N/A**.

## 1. Getting in (10 min)

- [ ] Title screen shows ONLINE on every device (and the game is the real build, not a dev build).
- [ ] The host enters a name and CREATE ROOM. The lobby offers **no VERSUS** and no mode choice.
- [ ] The room code and invite link appear. P2 joins by **typing the code**, P3 by **the invite link**, P4 by **picking the room
      from the list** (host made it LISTED) or the link on a phone.
- [ ] Everybody sees the same four names, four different colours, one HOST tag, and "PLAYERS 4/4".
- [ ] A fifth person (or the host's second browser) trying the code is told the room is full.
- [ ] Only the host sees START. After START: a 3-2-1 countdown on all four screens within about a second of each other.
- [ ] A name with markup (`<b>x</b>`) or a line break pasted in is refused with a message; an accented or non-English name is
      accepted and shows correctly on all four screens.

## 2. Flying together (10 min)

- [ ] Your own ship answers the controls with no delay you can feel. Say if it ever feels "rubbery" or snaps back.
- [ ] You can see everybody else's ship, with their name above it. Their movement is smooth (a little behind is normal).
- [ ] Everybody shoots asteroids together. Scores on each screen agree with each other (compare numbers aloud at the same moment).
- [ ] **Shots hit what they visibly touch.** Note any time a shot clearly passes through an asteroid or UFO and nothing happens,
      or you are hit by something that was not near you (write the time). A few of these on a bad connection is expected; many
      on a good one is a finding.
- [ ] Teammates' shots pass through your ship and never hurt you.
- [ ] Power-ups: each pickup goes to one player only; shield, rapid fire, multi-shot, slow motion, mega power look and sound the
      same for everybody who can see them.
- [ ] A UFO appears and shoots at someone. It is destroyed for everyone at once, and the kill feed says who.
- [ ] Laser and boost work and feel like the single-player game.
- [ ] Sound and music work; the kill feed (bottom left) names the right players.

## 3. Losing lives and coming back (5 min)

- [ ] When a ship is hit it respawns, protected, away from the action. The Lives number goes down by one, for that player only.
- [ ] Let one player run out of lives on purpose: "YOU ARE OUT" shows for them, "OUT" shows on everybody's scoreboard, and the
      others play on.
- [ ] A **Revive** pickup eventually drops. Whoever collects it brings the downed player back ("X revived Y" in the kill feed).
- [ ] Let everybody run out of lives. The round ends for all four at the same moment.

## 4. Results and the next round (3 min)

- [ ] The results screen shows **TEAM SCORE** (the sum), then each player's own score, best first. No "winner" and no WINS counts.
- [ ] "Next round in N" counts down, then a new countdown and a **fresh game** (score back to 0, lives back to 3, difficulty back
      to the start).
- [ ] Do nothing at all (nobody touches a key) for one whole round. The room should **return to the lobby** instead of starting
      another round, and the host can press START again.

## 5. Joining and leaving in the middle (8 min)

- [ ] Somebody leaves with **LEAVE ROOM**: the other three see the ship vanish and the player list shrink. Play carries on.
- [ ] That person joins again with the code during a round: they fly at once, with full lives.
- [ ] The **host** leaves. Another player becomes HOST (the tag moves) and can press START at the next lobby; the room does not close.
- [ ] Everybody leaves one by one: the last person leaving closes the room (listing it again shows nothing).

## 6. Bad connections (10 min)

Do each, then say what you saw on your own screen and on the others'. Good outcomes: a clear message, then back in the game.

- [ ] P3 **turns Wi-Fi off for 5 s**, then on. Others see RECONNECTING next to the name; P3 comes back to the **same ship, same
      score** and **the same lives**: while away the ship flickers and cannot be hit, and for 2 s after returning too. (Inside 15 s.)
- [ ] P3 **turns Wi-Fi off for 25 s.** Others see the seat removed after about 15 s. When P3's network returns they are told they
      lost their seat and land on the online menu. They can rejoin with the code.
- [ ] P2 **reloads the browser tab** mid-round: they come back to the same ship within about 10 s (seat held 15 s).
- [ ] P2 **closes the tab** and reopens the link later than 15 s: they are a new player.
- [ ] P4 switches **Wi-Fi to mobile data** (or the reverse) in the middle of a round.
- [ ] P4 puts the phone to **sleep for 20 s** (or switches tab for 20 s), then comes back.
- [ ] A player on **mobile data or a VPN** plays one full round. Note the on-screen ms figure (top centre) for each player.
- [ ] While one player has a bad link, the amber **"CONNECTION UNSTABLE"** warning appears for that player only, and the others'
      games are not slowed down.

## 7. Wrap-up (5 min)

- [ ] Everybody plays two full rounds in a row without anyone being dropped for no reason.
- [ ] Anyone feeling sick, or seeing flashing or tearing, says so.
- [ ] The server owner refreshes `/health`: `roomFaults` is still 0, `tickMs.p99` is still under 16, `droppedTicks` is 0 or small.
- [ ] The server owner saves the log for the session: `docker compose logs mp > session.log` (or `journalctl -u hull-havoc-mp`).

## What to write down for each PROBLEM

The time (to the second), who it happened to, what they were doing, the ms figure on their screen, their network type, and what the
other three saw at that moment. A screen recording of the player's side helps more than any description.

## Stop the test and report at once if

- Anyone ends up controlling somebody else's ship, or sees another player's name wrongly.
- A player cannot leave a room or the lobby appears frozen for all four.
- The server's `/health` stops answering, or `roomFaults` goes above 0.

## Playing with fewer than four people

To get through parts 2 to 5 alone (or with one friend), run the server with `MP_BOTS=1` and make the room **PRIVATE**: the host fills
the other seats with AI teammates ([multiplayer-bots.md](multiplayer-bots.md)). That tests the netcode, prediction, revives,
snapshots and the disconnect handling with real clients and the real server. It does **not** replace part 1 (four people joining by
code, link and list), the checks of what other people see on their own connections, or anything about four different networks.
