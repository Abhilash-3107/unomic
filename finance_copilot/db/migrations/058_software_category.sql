-- Software, apps and AI tools paid by the month had no category: a model that recognised
-- one answered Uncategorized. Films and music by subscription stay in Movies & OTT.
-- Not where Bills & Utilities was deleted, or has one of this name already.
INSERT OR IGNORE INTO categories (id, name, parent_id)
SELECT 'cat_bills_software', 'Software & Subscriptions', p.id FROM categories p
WHERE p.id = 'cat_bills_utilities' AND NOT EXISTS (
    SELECT 1 FROM categories c WHERE c.parent_id = p.id AND lower(c.name) = 'software & subscriptions');
