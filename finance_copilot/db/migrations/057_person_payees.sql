-- The exact payees a person was said to be in "Who is this?", as a JSON list
-- (db/queries/people.payee_token). `upi` stays what was typed in People, which finds by
-- the first letters of a name.
ALTER TABLE people ADD COLUMN payees TEXT;
