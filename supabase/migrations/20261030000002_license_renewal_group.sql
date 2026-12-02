-- ============================================================
-- Separates the renewal group from the license's grade span.
--
-- staff_licenses.grade_authorization records what the license covers
-- (K-6, 6-9, 9-12, K-12). NC's renewal split is by grade span served
-- (K-5 or 6-12), which isn't always the same thing: a K-12 art teacher in
-- a high school or a K-6 licensee teaching 6th grade both renew under 6-12.
--
-- renewal_group is now what ceuTargetProfile() matches against
-- ceu_renewal_requirements.grade_band, so the requirement rows move to
-- K-5 and 6-12. It only applies to teaching licenses, like grade_band.
-- K-12 and blank licenses stay null until someone picks a group, since the
-- license alone can't say which applies. A null shows no progress bars
-- rather than guessing at the wrong targets.
--
-- Depends on 20261030000001. The app must ship alongside this migration:
-- older code matches grade_authorization and would find no target rows.
-- ============================================================

BEGIN;

ALTER TABLE public.staff_licenses
    ADD COLUMN renewal_group text,
    ADD CONSTRAINT staff_licenses_renewal_group_check
        CHECK (renewal_group IS NULL OR renewal_group = ANY (ARRAY['K-5'::text, '6-12'::text]));

UPDATE public.staff_licenses
SET renewal_group = CASE grade_authorization
      WHEN 'K-6'  THEN 'K-5'
      WHEN '6-9'  THEN '6-12'
      WHEN '9-12' THEN '6-12'
    END
WHERE category = 'teaching'
  AND grade_authorization IN ('K-6', '6-9', '9-12');

DELETE FROM public.ceu_renewal_requirements
WHERE staff_category = 'teaching' AND grade_band IN ('K-12', '6-9');

UPDATE public.ceu_renewal_requirements
SET grade_band = 'K-5', notes = 'Grades K-5 renewal split. Applies to CPL license_type only.'
WHERE staff_category = 'teaching' AND grade_band = 'K-6';

UPDATE public.ceu_renewal_requirements
SET grade_band = '6-12', notes = 'Grades 6-12 renewal split. Applies to CPL license_type only.'
WHERE staff_category = 'teaching' AND grade_band = '9-12';

COMMENT ON COLUMN public.ceu_renewal_requirements.grade_band IS
    'Matches staff_licenses.renewal_group (K-5 or 6-12). NULL = not grade-banded.';

COMMIT;
