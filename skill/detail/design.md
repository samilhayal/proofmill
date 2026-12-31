# Design: research, three directions, choice

Required for every new app with a screen. Trends change all the time: decide from today's list and real screens, not from what you remember.

1. `trend --genre games --like "word puzzle"` (calls no model): what is rising in the App Store, Product Hunt, GitHub, Hacker News, and
   screenshots of similar apps. The list is saved every day; "how many places it rose" is not known before a few days have passed.
   `--genre`: games, health, education, entertainment, finance, productivity, social, lifestyle, photo, food, travel, music, shopping, sports, news, utilities, books.
2. `research --repo D --kind design --like "word puzzle" --genre games "one question"`. Put the user, the moment and the feeling you want into the question.
   Two models look at the same screens apart, then object to each other once: "does it fit us, and why?"
   Result: `design-directions.md` (directions) and `design.md` (rules).
3. **Build three directions as real screens.** Pick the three that differ most. For each, `docs/proofmill/directions/<name>.html`: the first screen of the app, one file,
   real content, with its motion and touch response working. A change of colour is not a direction: feeling, layout and motion have to differ.
   `directions --repo D` opens them on a phone size, takes their pictures and reports overflow and too much text (calls no model).
4. Show the pictures to the user and ask with choices; your suggestion and its reason in one sentence. If they say "none", ask what put them off and do it again.
5. Write the choice into `design.md`: `Chosen direction: <name>`. Without this line the engine does not start screen work. Copy the colour, type, motion and
   touch rules of the chosen direction into the same file and commit it.

**Signs of a template.** `tools` shows whether the design detector is there; if not, ask the user once and install it with `tools --install` (about 30 MB, only into Proofmill's own folder, no tokens).
`ready` then looks at every screen the flows reach for known signs: gradient text, cards in cards, pale text, tiny type, purple by default. Fix them. If the chosen direction really wants one, say why in
`proofmill.play.json`: `"design": {"allow": {"overused-font": "it is the brand's font"}}`; never allow one only to get past `ready`.

**Few words.** For every text ask: could an icon, picture, colour, number or motion say this? Only these stay text: an icon whose meaning is unclear,
money, deleting, permissions. An icon always has a name for screen readers. The robot counts words per screen (`proofmill.play.json`: `"words": {"max": 45}`);
set apart a place meant for reading with `"allow": ["article"]`, do not raise the limit.
