-- Стартовые марки ОКСН/ОКЛ: модули «красный, зелёный, натуральные», волокна по ANSI/TIA-598 —
-- как у отечественных производителей. Раньше и модули, и волокна шли по отечественному ряду с красного.
-- Перекрашиваем только марки, которые оператор не менял: название и все цвета как в прежнем пресете.
-- Номера волокон и все соединения остаются прежними — меняются только цвета в справочнике.
CREATE TEMP TABLE old_ru (i int PRIMARY KEY, name text, hex text);
--> statement-breakpoint
INSERT INTO old_ru VALUES (1, 'Красный', '#e02b2b'), (2, 'Зелёный', '#17a81a'), (3, 'Синий', '#1f6fd0'), (4, 'Жёлтый', '#f2d024'), (5, 'Белый', '#f4f4f4'), (6, 'Серый', '#9a9a9a'), (7, 'Коричневый', '#8b5a2b'), (8, 'Фиолетовый', '#8a3ffc'), (9, 'Оранжевый', '#ff8c1a'), (10, 'Чёрный', '#303030'), (11, 'Розовый', '#ff8fb1'), (12, 'Бирюзовый', '#30c7c7');
--> statement-breakpoint
CREATE TEMP TABLE new_tia (i int PRIMARY KEY, name text, hex text);
--> statement-breakpoint
INSERT INTO new_tia VALUES (1, 'Синий', '#1f6fd0'), (2, 'Оранжевый', '#ff8c1a'), (3, 'Зелёный', '#17a81a'), (4, 'Коричневый', '#8b5a2b'), (5, 'Серый', '#9a9a9a'), (6, 'Белый', '#f4f4f4'), (7, 'Красный', '#e02b2b'), (8, 'Чёрный', '#303030'), (9, 'Жёлтый', '#f2d024'), (10, 'Фиолетовый', '#8a3ffc'), (11, 'Розовый', '#ff8fb1'), (12, 'Бирюзовый', '#30c7c7');
--> statement-breakpoint
CREATE TEMP TABLE starter_types AS
SELECT ct.id, (SELECT count(*) FROM cable_type_modules m WHERE m.cable_type_id = ct.id) AS modules
FROM cable_types ct
WHERE ct.name IN ('ОКСН 1×8', 'ОКСН 2×8 (16)', 'ОКСН 4×8 (32)', 'ОКСН 4×12 (48)', 'ОКЛ 6×12 (72)', 'ОКЛ 12×12 (144)')
  AND EXISTS (SELECT 1 FROM cable_type_fibers f WHERE f.cable_type_id = ct.id)
  AND NOT EXISTS (
    SELECT 1 FROM cable_type_modules m LEFT JOIN old_ru r ON r.i = m.module_no
    WHERE m.cable_type_id = ct.id AND (r.i IS NULL OR m.color_name <> r.name OR m.color_hex <> r.hex OR m.color_marks <> 0))
  AND NOT EXISTS (
    SELECT 1 FROM cable_type_fibers f LEFT JOIN old_ru r ON r.i = f.position
    WHERE f.cable_type_id = ct.id AND (r.i IS NULL OR f.color_name <> r.name OR f.color_hex <> r.hex OR f.color_marks <> 0));
--> statement-breakpoint
UPDATE cable_type_modules m
SET color_name = CASE WHEN s.modules > 1 AND m.module_no = 1 THEN 'Красный' WHEN s.modules > 1 AND m.module_no = 2 THEN 'Зелёный' ELSE 'Натуральный' END,
    color_hex = CASE WHEN s.modules > 1 AND m.module_no = 1 THEN '#e02b2b' WHEN s.modules > 1 AND m.module_no = 2 THEN '#17a81a' ELSE '#e8e0c8' END
FROM starter_types s WHERE m.cable_type_id = s.id;
--> statement-breakpoint
UPDATE cable_type_fibers f SET color_name = t.name, color_hex = t.hex
FROM starter_types s, new_tia t WHERE f.cable_type_id = s.id AND t.i = f.position;
--> statement-breakpoint
DROP TABLE old_ru, new_tia, starter_types;
--> statement-breakpoint
-- Схема для модулей новых марок в конструкторе — у всех операторов, как у новых.
INSERT INTO color_schemes (tenant_id, name, colors)
SELECT t.id, 'Модули: красный, зелёный, натуральные',
       '[{"name":"Красный","hex":"#e02b2b"},{"name":"Зелёный","hex":"#17a81a"}]'::jsonb
         || (SELECT jsonb_agg('{"name":"Натуральный","hex":"#e8e0c8"}'::jsonb) FROM generate_series(1, 10))
FROM tenants t
ON CONFLICT (tenant_id, name) DO NOTHING;
