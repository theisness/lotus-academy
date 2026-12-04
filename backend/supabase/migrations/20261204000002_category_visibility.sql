-- 公共栏目按书的可见性隐藏：栏目（连同子栏目）里有书、但当前用户一本都看不到时，
-- 这个栏目对他不可见（标签不显示）。管理员全可见；空栏目照旧所有人可见。
-- 个人栏目规则不变（只有主人可见）。

CREATE OR REPLACE FUNCTION is_category_visible(c categories, viewer UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  tree UUID[];
BEGIN
  IF c.shelf_type = 'private' THEN
    RETURN viewer IS NOT NULL AND c.owner_id = viewer;
  END IF;

  IF viewer IS NOT NULL AND EXISTS (
    SELECT 1 FROM profiles WHERE id = viewer AND role = 'admin'
  ) THEN
    RETURN TRUE;
  END IF;

  -- 本栏目 + 子栏目（只有一层）
  SELECT array_agg(id) INTO tree
  FROM categories
  WHERE id = c.id OR parent_id = c.id;

  -- 空栏目：所有人可见（保持原行为）
  IF NOT EXISTS (SELECT 1 FROM book_categories WHERE category_id = ANY(tree)) THEN
    RETURN TRUE;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM book_categories bc
    JOIN books b ON b.id = bc.book_id
    WHERE bc.category_id = ANY(tree)
      AND is_book_visible(b, viewer)
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION is_category_visible(categories, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION is_category_visible(categories, UUID) TO anon, authenticated;

DROP POLICY IF EXISTS categories_select ON categories;
CREATE POLICY categories_select ON categories
  FOR SELECT USING (is_category_visible(categories.*, auth.uid()));
