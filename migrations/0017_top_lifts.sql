-- Top 3 lifts on a public profile (opt-in; NULL = hidden). JSON: [{"name":"Bench Press","kg":72.5,"reps":6,"at":1765000000000}].
ALTER TABLE profiles ADD COLUMN top_lifts TEXT;
