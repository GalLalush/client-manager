# ניהול לקוחות

אתר סטטי (`docs/`) מעל Supabase (`supabase/`): מסד נתונים, התחברות, קבצים ופונקציית שרת אחת.

- `docs/config.js`: כתובת הפרויקט ב-Supabase והמפתח הציבורי.
- `supabase/schema.sql`: הטבלאות וההרשאות. כל ההרשאות נאכפות במסד הנתונים.
- `supabase/functions/api/index.ts`: ניהול אנשים, קישורי כניסה, וגישת הקריאה לבוט. מותקנת בלי `verify_jwt`, כי היא בודקת את הזהות בעצמה.

## העברה לבעלים אחר

1. באתר: "אנשים והרשאות", עריכת האדם, "העברת הבעלות על האתר".
2. ב-Supabase: העברת הפרויקט לארגון של הבעלים החדש, בהגדרות הפרויקט.
3. ב-GitHub: העברת המאגר בהגדרות. הכתובת של האתר משתנה לפי שם החשבון החדש, וצריך להפעיל שם שוב את Pages.

## בעלים ששכח סיסמה

מריצים ב-SQL Editor של Supabase, ופותחים את הכתובת שמתקבלת אחרי `כתובת-האתר/#invite=`:

```sql
with t as (select encode(extensions.gen_random_bytes(32), 'hex') as v),
     i as (insert into public.invites (token_hash, member_id)
           select encode(extensions.digest(t.v, 'sha256'), 'hex'), m.id
           from t, public.members m where m.role = 'owner')
select v from t;
```
