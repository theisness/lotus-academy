-- 子栏目：categories 加 parent_id，只支持一层（父栏目本身必须是顶级）
-- 父栏目被删时子栏目一起删（book_categories 随之级联清理，书本身不动）

ALTER TABLE categories
  ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES categories(id) ON DELETE CASCADE;

COMMENT ON COLUMN categories.parent_id IS '父栏目 id；NULL 为顶级栏目。只允许一层';

CREATE INDEX IF NOT EXISTS idx_categories_parent ON categories(parent_id);

-- 子栏目必须与父栏目同书架、同主人（个人书房），且父栏目自己是顶级
CREATE OR REPLACE FUNCTION check_category_parent()
RETURNS TRIGGER AS $$
DECLARE
  p categories%ROWTYPE;
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_id = NEW.id THEN
    RAISE EXCEPTION '栏目不能以自己为父栏目';
  END IF;
  SELECT * INTO p FROM categories WHERE id = NEW.parent_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '父栏目不存在';
  END IF;
  IF p.parent_id IS NOT NULL THEN
    RAISE EXCEPTION '只支持一层子栏目';
  END IF;
  IF p.shelf_type <> NEW.shelf_type THEN
    RAISE EXCEPTION '子栏目必须与父栏目在同一书架';
  END IF;
  IF NEW.shelf_type = 'private' AND p.owner_id <> NEW.owner_id THEN
    RAISE EXCEPTION '不能挂到别人的栏目下';
  END IF;
  IF EXISTS (SELECT 1 FROM categories c WHERE c.parent_id = NEW.id) THEN
    RAISE EXCEPTION '已有子栏目的栏目不能再挂到别的栏目下';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS categories_check_parent ON categories;
CREATE TRIGGER categories_check_parent
  BEFORE INSERT OR UPDATE OF parent_id ON categories
  FOR EACH ROW EXECUTE FUNCTION check_category_parent();
