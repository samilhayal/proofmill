# The phone needs a password, not a network

**Why it came up.** The page on the phone worked only over a private Tailscale network, so the phone had to run a VPN. An owner did not want one on a phone that is also for work.

**Decision.** Tailscale runs on the computer only and gives the page an https address on the internet (Funnel). A password is the lock. It is set on the computer's own page, never in a command or a chat, and only its scrypt hash is kept. The side that faces the internet listens on its own port and shows nothing before the password, not even the project's name. After five wrong tries everybody waits, up to an hour; a phone that is in stays in for 90 days, and a new password signs every phone out.

**What it costs.** One lock instead of two: whoever has the password sees the page and can change the criteria and the models. Nothing can be started or stopped from it. A stranger who keeps guessing can keep the owner from signing in on a new phone; the owner then sets a new password at the computer. The address closes when the page server ends.
