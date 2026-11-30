CREATE TRIGGER IF NOT EXISTS polar_admission_signup AFTER INSERT ON user
WHEN EXISTS (
  SELECT 1 FROM polar_admission_generation
  WHERE singleton = 1 AND mode = 'active' AND grant_id IS NOT NULL
)
BEGIN
  INSERT INTO polar_admission_customer (user_id, customer_id, tier)
  VALUES (NEW.id, NULL, 'free');
END;
