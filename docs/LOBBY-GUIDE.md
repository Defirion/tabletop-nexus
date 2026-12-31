# Nexus Lobby Guide

**Status:** Guidance for every game in the library. It adds no compatibility requirement; `GAME-CONTRACT.md` has those.

The lobby is everything between opening a game and its first turn, and the way back to it afterwards. Friends move from one game to the next in an evening, so the lobby is the same in all of them: same order, same words, same places. Only the colours, the picture and the game's own questions differ.

**The test:** a friend who taps a link is seated after typing a name and tapping once, without asking anyone. The host has a running game after two taps. A phone that slept or reloaded is back in its seat after none.

## Seven rules

1. **One next step.** At most one highlighted button for it on a screen. Sharing the link may be highlighted too, because until enough friends are here that is the next step.
2. **Same order.** Name of the game, table code, crew, game setup, what is only for you, table options, leave. The bar at the bottom always says what happens next.
3. **Same words.** *Table* (never room, lobby or session), *table code*, *seat*, *host*, *crew*, *away* (never offline). Sentence case, no jargon.
4. **Settings are closed and show their value.** The defaults can always be played. Guests see what the host has chosen.
5. **Nothing is grey without a line that says why.** Use `aria-disabled`, so that a tap can say it too.
6. **Nobody loses anything** when the server sends something: typed text, focus and scroll position stay.
7. **Never show a server's own sentence.** Every refusal has words of its own and a way on.

## Screens

| Screen | Heading | What is on it |
| --- | --- | --- |
| Front door, no table | Start a table | Picture, name, **Start a table**, link "I have a table code" |
| Front door, one open table | {host}’s table is open | Seats taken, name, **Sit down** |
| Opened by a link or QR code | Join {host}’s table | Name, filled in when known, **Sit down**. Never seat anyone without the tap |
| Playing, full or locked | says which | No name field. The page keeps looking and changes by itself. During a game, "Were you playing?" lists who is away |
| The link's table is gone | front door | Note "That table isn’t open any more." |
| Coming back | Back to your seat… | Nothing to tap. After 10 seconds a closed card **Options**, with **Leave this seat and start over**, which asks first |
| The table | the game's name | See below |
| After the game | the result | The host gets **Play again**. Seats and setup stay |

**The table.** The code card holds the QR code, **Share the link** where the browser has a share menu, and **Copy the link**. It is open for whoever started the table and closed for guests. Each player is a row with a name and "You", "Host" or "Away"; one's own row has **Rename**, and the host sees **Remove**. A free seat is a row that invites a friend.

**The bar** has one line, and a button only for who can use it: "You need 2 more players", "3 players at the table", "You’re in. Ana starts the game.", "Ana is away. Waiting a moment…".

**Table options**

| For everybody | For the host |
| --- | --- |
| **How to play**: the rules on one page, in the game | **Make {name} the host** |
| **Show on a TV or tablet**, if there is a board page | **Lock table**: no new seats, and whoever has one gets back in |
| | **Close table** |

Anything that takes something away asks first. The safe button has the focus. A question ignores taps for its first 0.4 seconds, because the second tap of a double tap would otherwise answer it.

## Who is host

- The role never moves by itself. Sharing the link puts the host's page in the background, and phones then drop the connection.
- After **two minutes** away, the others are offered **Take over as host**. The first tap wins, and everybody reads who is host now.
- A host who leaves passes the role on at once, to the next player who is there.
- Nobody is removed during a game.
- Somebody whose phone lost its seat during a game taps their name at the front door. The host reads "{name} wants their seat back" and taps **Let them in** or **Not now**. The seat gets a new key, so the old phone cannot take it back. After a no, nobody can ask for that seat for a minute.

## Connection

- After 1.5 seconds without one: "Reconnecting. Your seat is safe." Buttons that send wait until it is back.
- A saved seat is given up only when the server says that it is gone, never because of silence.
- When the game itself has left the table, say so: `GAME-CONTRACT.md`, "When a game leaves the table".
- The seat is stored under the game's id, which therefore never changes.

## Sizes and access

- Text is at least 14 px, normally 16, in `rem`. Everything one taps is at least 44 px high and wide; main buttons are 52 to 60 high.
- It fits 320 px without sideways scrolling, also with text at 200 %. From 800 px there are two columns.
- Everything works with a keyboard only. A new screen moves the focus to its heading.
- One polite live region outside the redrawn part tells a screen reader who came, who left, and what the bar says.
- Reduced motion is respected. A colour never carries a meaning alone.
- `vh` comes before `dvh`, and nothing needs a browser newer than Safari 15.

## What a game decides

Its colours, fonts and lobby picture; the number of seats; its own setup, such as teams, a mode or a board; what is "only for you"; the words on its How to play page. How the server and the page talk stays the game's own business.

## Checklist for a new game

- [ ] Friend with a link: name and one tap. Host: two taps. Reload or sleep: none.
- [ ] Three phones sit down, rename, go away, come back, play, and play again.
- [ ] The host opens another app for a minute and is still host.
- [ ] Every setting shows its value to guests as well.
- [ ] How to play, Lock table and Close table are in the table options.
- [ ] The link in a chat shows a title, a text and a picture, and no table code in them.
- [ ] 320 px wide, on its side, text at 200 %, keyboard only.
