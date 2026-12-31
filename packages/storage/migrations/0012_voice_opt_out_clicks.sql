-- The interaction ID of the newest click that opted the person out. IDs grow with time, so an undo that Discord
-- replays from before that click leaves the opt-out. Null for one recorded before clicks were.
ALTER TABLE voice_opt_outs ADD COLUMN click_id INTEGER;
ALTER TABLE voice_global_opt_outs ADD COLUMN click_id INTEGER;
