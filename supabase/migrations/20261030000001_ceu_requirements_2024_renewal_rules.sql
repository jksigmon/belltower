-- ============================================================
-- Aligns ceu_renewal_requirements with NC's current renewal split.
--
-- 20260920000001 seeded the older LICN-005 table. The State Board revised
-- it for educators renewing on or after June 30, 2024, and the current NCDPI
-- renewal page (checked 2026-10-30) lists:
--   Grades K-5:        3 Subject Area       / 3 Literacy / 2 General
--   Grades 6-12:       4 Subject Area       / 4 General
--   Student Services:  4 Prof. Discipline   / 4 General
--   Administrators:    4 Executive's Role   / 4 General
-- The 2 Digital Learning credits are gone for every educator, and for K-5
-- they became General credits. G.S. 115C-270.30(c)(3) also bars the State
-- Board from requiring credits solely on digital learning.
--
-- grade_band still matches staff_licenses.grade_authorization, so 'K-6' and
-- 'K-12' take the K-5 split and '6-9' and '9-12' take the 6-12 split.
--
-- With the category gone, entries filed under digital_learning would drop
-- off every progress bar, so they move to general_other. Each move gets an
-- audit row (changed_by is null: a migration, not a person). Verification
-- status is untouched. The category stays in the CHECK constraint so older
-- audit rows remain valid.
-- ============================================================

BEGIN;

UPDATE public.ceu_renewal_requirements
SET category_targets = CASE
      WHEN staff_category = 'teaching' AND grade_band IN ('K-6', 'K-12')
        THEN '{"literacy":3,"content":3,"general_other":2}'::jsonb
      WHEN staff_category = 'teaching' AND grade_band IN ('6-9', '9-12')
        THEN '{"content":4,"general_other":4}'::jsonb
      WHEN staff_category = 'admin'
        THEN '{"administration":4,"general_other":4}'::jsonb
      WHEN staff_category = 'support'
        THEN '{"professional_discipline":4,"general_other":4}'::jsonb
    END,
    source_citation = CASE staff_category
      WHEN 'admin' THEN 'NC SBE Policy LICN-005 (renewals on or after 06/30/2024); NCDPI renewal page; 16 NCAC 06C .0363'
      ELSE 'NC SBE Policy LICN-005 (renewals on or after 06/30/2024); NCDPI renewal page; 16 NCAC 06C .0362'
    END,
    last_verified_date = '2026-10-30';

WITH moved AS (
    UPDATE public.staff_license_ceus
    SET category = 'general_other'
    WHERE category = 'digital_learning'
    RETURNING id, employee_id, school_id
)
INSERT INTO public.staff_license_ceu_history (ceu_id, employee_id, school_id, changed_by, change_type, field_changes)
SELECT id, employee_id, school_id, NULL, 'updated',
       '{"category":{"old":"digital_learning","new":"general_other"}}'::jsonb
FROM moved;

COMMIT;
