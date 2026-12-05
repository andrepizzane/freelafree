-- ============================================================
--  FreelaFree — Pagamento retido + entrega do projeto
--  freelafree-entrega.sql
--
--  Fluxo novo do match:
--    ativo -> pago_retido -> entregue -> concluido
--
--  Seguro para rodar mais de uma vez (idempotente):
--    mysql -u root -p freelafree < freelafree-entrega.sql
-- ============================================================

USE freelafree;

DROP PROCEDURE IF EXISTS ff_add_coluna;
DELIMITER $$
CREATE PROCEDURE ff_add_coluna(IN p_tabela VARCHAR(64), IN p_coluna VARCHAR(64), IN p_definicao VARCHAR(255))
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_tabela AND COLUMN_NAME = p_coluna
    ) THEN
        SET @sql = CONCAT('ALTER TABLE ', p_tabela, ' ADD COLUMN ', p_coluna, ' ', p_definicao);
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
    END IF;
END$$
DELIMITER ;

-- ── matches: datas e origem da liberação ────────────────────
CALL ff_add_coluna('matches', 'entregue_em',          'DATETIME NULL');
CALL ff_add_coluna('matches', 'liberado_em',          'DATETIME NULL');
CALL ff_add_coluna('matches', 'liberacao_automatica', 'TINYINT NOT NULL DEFAULT 0');

-- ── mensagens: marca a mensagem que é a entrega do projeto ──
CALL ff_add_coluna('mensagens', 'entrega', 'TINYINT NOT NULL DEFAULT 0');

DROP PROCEDURE IF EXISTS ff_add_coluna;

-- ── matches.status: se ainda for ENUM, vira VARCHAR(20) ─────
--  (os novos valores 'pago_retido' e 'entregue' não cabem no ENUM antigo;
--   o valor padrão que já existia é preservado — o TRIM tira as aspas que
--   o MariaDB devolve junto do default)
SET @tipo := (SELECT DATA_TYPE FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'matches' AND COLUMN_NAME = 'status');
SET @def  := (SELECT TRIM(BOTH '''' FROM COALESCE(COLUMN_DEFAULT, 'ativo')) FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'matches' AND COLUMN_NAME = 'status');
SET @sql  := IF(@tipo = 'enum',
                CONCAT('ALTER TABLE matches MODIFY status VARCHAR(20) NOT NULL DEFAULT ''', @def, ''''),
                'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Índice para o job que libera entregas paradas há 7 dias
SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'matches' AND INDEX_NAME = 'idx_match_status_entrega');
SET @sql := IF(@idx = 0,
               'CREATE INDEX idx_match_status_entrega ON matches (status, entregue_em)',
               'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SELECT 'Migração de pagamento retido aplicada.' AS status;
