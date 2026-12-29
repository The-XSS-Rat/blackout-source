-- Callsigns are unique ignoring case ("Rat" and "rat" are the same name).
CREATE UNIQUE INDEX accounts_callsign_ci ON accounts (lower(callsign)) WHERE callsign IS NOT NULL;
