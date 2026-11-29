-- Which version of the Terms of Use and Privacy Policy the account accepted, and when (server time).
-- Lets a reinstalled app skip the terms step for the same account, and keeps a record of consent.
-- Deleted with the account.
ALTER TABLE users ADD COLUMN terms_version TEXT;
ALTER TABLE users ADD COLUMN terms_accepted_at INTEGER;
