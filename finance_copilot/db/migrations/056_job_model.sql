-- Migration 056: a sorting job remembers the model chosen when its statement was added.
-- JSON (queries/app_settings.py, model_now), never with a key. NULL until a model, or none,
-- has been chosen; a job from before this column gets the one in use at the next start.
ALTER TABLE annotation_jobs ADD COLUMN model TEXT;
