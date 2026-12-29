# The networking theme

Blackout is a networking game. A country's network has gone dark. The players are field network engineers who bring it back online, site by site, from the internet edge to the core. The Game Master runs the outage. The players win when the site that holds the Gem is back online before the last round ends; the Game Master wins if it stays dark.

New cards, questions and texts must be about building, running and repairing networks: routing, switching, addressing, DNS, wireless, cabling, cloud networking, web delivery, monitoring and operations.

## Words on screen and names in the code

Card and hero ids are the name on screen in lower case with dashes: Clear the ARP Table is `clear-the-arp-table`. Ids are stored in games, decks, collections and the event log, so renaming one needs a data migration.

| In the code | On screen |
|---|---|
| domain `web`, `routing`, `addressing`, `wireless`, `cloud`, `cabling` | the same words |
| zone `edge`, `access`, `distribution`, `core` | Internet edge, Access, Distribution, Core |
| asset | site |
| restored | back online |
| HP, damage | faults left, faults cleared |
| kind `fix`, stat `fixPower` | Fix, FIX |
| kind `snag`, stat `snagPower` | Snag, SNAG |
| kind `check` | Check |
| kind `counter` | Setback |
| kind `repair` | Relapse |
| kind `infrastructure` | Root Cause |
| kind `rollback` | Rollback |
| kind `blindSpot` | Blind Spot |
| `goodMatch` | GOOD MATCH: the fix and the site have the same domain |
| keyword `probe` | Probe |
| keyword `chain` | Chain |
| keyword `hop` | Hop |
| keyword `reclaim` | Reclaim |
| keyword `bypass` | Bypass |
| keyword `lockIn` | Lock-in |
| keyword `freeze` | Freeze |
| keyword `redHerring` | Red Herring |
| keyword `lasting` | Lasting |

A card's `ref` names a networking standard (RFC, IEEE, ITU-T, TIA, ISO/IEC); the content check enforces the format.
