// ============================================================
//  FreelaFree — Rotas de Matches
//  routes/matches.js
// ============================================================

const express = require('express');
const router  = express.Router();
const db = require('../db/connection');
const { autenticar } = require('../middleware/autenticar');
const entregas = require('../utils/entregas');
const { uploadAnexo, descartarArquivo } = require('../utils/uploadAnexo');

// ── MODELO DE NEGÓCIO ───────────────────────────────────────
// A taxa de 5% é cobrada do CONTRATANTE (acréscimo sobre o valor da proposta).
// O FREELANCER RECEBE 100% do valor que propôs — este é o diferencial da
// plataforma frente a concorrentes (~20%), que descontam do freelancer.
//
//   Valor acordado na proposta ...... R$ 350,00
//   Freelancer recebe (100%) ........ R$ 350,00
//   Taxa FreelaFree (5%) ............ R$  17,50  (paga pelo contratante)
//   Total desembolsado .............. R$ 367,50
//
const TAXA_PLATAFORMA = 0.05; // 5% sobre o valor da proposta, cobrado do contratante

// O valor cobrado é o da PROPOSTA ACEITA (o contrato), e não o orçamento
// anunciado no projeto — que é apenas um teto de referência.
//
// Fonte primária: matches.proposta_id (vínculo direto criado no aceite).
// Fallback: registros antigos com proposta_id NULL → busca pela proposta
// aceita do mesmo projeto/freelancer.
const SUB_PROPOSTA = `
  COALESCE(
    (SELECT pr.valor FROM propostas pr WHERE pr.id = m.proposta_id),
    (SELECT pr.valor FROM propostas pr
       WHERE pr.projeto_id    = m.projeto_id
         AND pr.freelancer_id = m.freelancer_id
         AND pr.status        = 'aceita'
       ORDER BY pr.id DESC LIMIT 1)
  ) AS valor_acordado,
  COALESCE(
    (SELECT pr.prazo_proposto FROM propostas pr WHERE pr.id = m.proposta_id),
    (SELECT pr.prazo_proposto FROM propostas pr
       WHERE pr.projeto_id    = m.projeto_id
         AND pr.freelancer_id = m.freelancer_id
         AND pr.status        = 'aceita'
       ORDER BY pr.id DESC LIMIT 1)
  ) AS prazo_acordado
`;

// Reputação: média e total de avaliações de cada ponta do match.
const SUB_REPUTACAO = `
  (SELECT ROUND(AVG(a.nota),2) FROM avaliacoes a WHERE a.avaliado_id = m.freelancer_id)  AS freelancer_nota,
  (SELECT COUNT(*)             FROM avaliacoes a WHERE a.avaliado_id = m.freelancer_id)  AS freelancer_avaliacoes,
  (SELECT ROUND(AVG(a.nota),2) FROM avaliacoes a WHERE a.avaliado_id = m.contratante_id) AS contratante_nota,
  (SELECT COUNT(*)             FROM avaliacoes a WHERE a.avaliado_id = m.contratante_id) AS contratante_avaliacoes,
  (SELECT COUNT(*) FROM avaliacoes a WHERE a.match_id = m.id AND a.avaliador_id = ?)     AS ja_avaliei
`;

// GET /api/matches/meus
router.get('/meus', autenticar, async (req, res) => {
    try {
        const [rows] = await db.query(
            `SELECT m.*,
               p.titulo AS projeto_titulo, p.categoria, p.descricao AS projeto_descricao,
               p.orcamento, p.prazo,
               ${SUB_PROPOSTA},
               ${SUB_REPUTACAO},
               uf.nome AS freelancer_nome, uf.email AS freelancer_email, uf.foto_url AS freelancer_foto_url,
               uc.nome AS contratante_nome, uc.email AS contratante_email, uc.foto_url AS contratante_foto_url,
               (SELECT COUNT(*) FROM mensagens ms WHERE ms.match_id = m.id) AS total_mensagens,
               (SELECT COUNT(*) FROM mensagens ms WHERE ms.match_id = m.id AND ms.lida = 0 AND ms.remetente_id <> ?) AS nao_lidas
             FROM matches m
             JOIN projetos p  ON p.id = m.projeto_id
             JOIN usuarios uf ON uf.id = m.freelancer_id
             JOIN usuarios uc ON uc.id = m.contratante_id
             WHERE m.freelancer_id = ? OR m.contratante_id = ?
             ORDER BY m.criado_em DESC`,
            [req.usuario.id, req.usuario.id, req.usuario.id, req.usuario.id]
        );
        return res.json(rows);
    } catch (err) {
        console.error('[matches/meus]', err);
        return res.status(500).json({ erro: 'Erro ao buscar matches.' });
    }
});

// GET /api/matches/:id
router.get('/:id', autenticar, async (req, res) => {
    try {
        const [[match]] = await db.query(
            `SELECT m.*,
               p.titulo AS projeto_titulo, p.categoria, p.descricao AS projeto_descricao,
               p.orcamento, p.prazo,
               ${SUB_PROPOSTA},
               uf.nome AS freelancer_nome, uf.email AS freelancer_email, uf.foto_url AS freelancer_foto_url,
               uc.nome AS contratante_nome, uc.email AS contratante_email, uc.foto_url AS contratante_foto_url
             FROM matches m
             JOIN projetos p  ON p.id = m.projeto_id
             JOIN usuarios uf ON uf.id = m.freelancer_id
             JOIN usuarios uc ON uc.id = m.contratante_id
             WHERE m.id = ? AND (m.freelancer_id = ? OR m.contratante_id = ?)`,
            [req.params.id, req.usuario.id, req.usuario.id]
        );
        if (!match) return res.status(404).json({ erro: 'Match não encontrado.' });
        return res.json(match);
    } catch (err) {
        console.error('[matches/:id]', err);
        return res.status(500).json({ erro: 'Erro ao buscar match.' });
    }
});

// PATCH /api/matches/:id/concluir
// Registra o pagamento pelos métodos simulados (transferência, boleto, cartão).
// O Pix real passa por routes/pagamentos-mp.js. Nos dois casos o valor fica
// RETIDO (status pago_retido) até o contratante aprovar a entrega — o projeto
// só vira "concluido" em POST /:id/aprovar (ou na aprovação automática).
// A comissão é calculada AQUI (servidor) — nunca no cliente.
router.patch('/:id/concluir', autenticar, async (req, res) => {
    try {
        const [[match]] = await db.query(
            `SELECT m.*, ${SUB_PROPOSTA} FROM matches m WHERE m.id = ?`,
            [req.params.id]
        );
        if (!match) return res.status(404).json({ erro: 'Match não encontrado.' });

        // Só o CONTRATANTE paga.
        if (match.contratante_id !== req.usuario.id) {
            return res.status(403).json({ erro: 'Apenas o contratante pode pagar.' });
        }
        if (entregas.STATUS_PAGOS.includes(match.status)) {
            return res.status(409).json({ erro: 'Este projeto já foi pago.' });
        }

        // O valor cobrado é o da PROPOSTA ACEITA — não o orçamento do projeto,
        // e não um valor arbitrário vindo do frontend.
        const valorAcordado = Number(match.valor_acordado);
        if (!valorAcordado || valorAcordado <= 0) {
            return res.status(400).json({
                erro: 'Não há proposta aceita com valor válido para este match.'
            });
        }

        const metodo = ['pix', 'transferencia', 'boleto', 'cartao']
            .includes(req.body?.metodo_pagamento) ? req.body.metodo_pagamento : 'pix';

        // Taxa é ACRÉSCIMO cobrado do contratante — não desconto do freelancer.
        const taxa      = Number((valorAcordado * TAXA_PLATAFORMA).toFixed(2));
        const repassado = valorAcordado;                        // freelancer recebe 100%
        const totalPago = Number((valorAcordado + taxa).toFixed(2)); // contratante desembolsa

        const ok = await entregas.reterPagamento(match.id, {
            valorTotal: totalPago, taxa, valorRepassado: repassado, metodo
        });
        if (!ok) return res.status(409).json({ erro: 'Este projeto já foi pago.' });

        return res.json({
            mensagem: 'Pagamento confirmado! O valor ficou retido até a aprovação da entrega.',
            status:          'pago_retido',
            valor_acordado:  valorAcordado, // valor da proposta
            valor_repassado: repassado,     // freelancer recebe integral (após aprovar a entrega)
            taxa_plataforma: taxa,          // paga pelo contratante
            valor_pago:      totalPago,     // total desembolsado
            metodo_pagamento: metodo
        });
    } catch (err) {
        console.error('[matches/concluir]', err);
        return res.status(500).json({ erro: 'Erro ao registrar o pagamento.' });
    }
});

// Recebe o arquivo da entrega e converte erros do multer em respostas claras.
function receberEntrega(req, res, next) {
    uploadAnexo.single('arquivo')(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ erro: 'Arquivo muito grande (máx. 200MB).' });
        }
        console.error('[matches/entregar] upload:', err);
        return res.status(400).json({ erro: 'Não foi possível receber o arquivo.' });
    });
}

// POST /api/matches/:id/entregar   (multipart: arquivo? , link? , nota?)
// Só o FREELANCER, e só com o pagamento já retido. Cria a mensagem de entrega
// no chat, muda o status para "entregue" e avisa o contratante.
router.post('/:id/entregar', autenticar, receberEntrega, async (req, res) => {
    const recusar = (codigo, erro) => { descartarArquivo(req.file); return res.status(codigo).json({ erro }); };
    try {
        const [[match]] = await db.query('SELECT * FROM matches WHERE id = ?', [req.params.id]);
        if (!match) return recusar(404, 'Match não encontrado.');
        if (match.freelancer_id !== req.usuario.id) {
            return recusar(403, 'Apenas o freelancer deste projeto pode enviar a entrega.');
        }
        if (match.status === 'concluido') return recusar(409, 'Este projeto já foi concluído.');
        if (match.status === 'entregue')  return recusar(409, 'A entrega já foi enviada. Aguarde a aprovação do contratante.');
        if (match.status !== 'pago_retido') {
            return recusar(409, 'O pagamento ainda não foi confirmado. Aguarde o contratante pagar antes de enviar a entrega.');
        }

        const link = String(req.body?.link || '').trim();
        const nota = String(req.body?.nota || '').trim().slice(0, 1000);
        if (!req.file && !link) return recusar(400, 'Anexe um arquivo ou informe um link.');
        if (link && !/^https?:\/\/\S+$/i.test(link)) {
            return recusar(400, 'O link precisa começar com http:// ou https://');
        }

        // Troca o status primeiro (UPDATE condicional): se dois envios chegarem juntos, só um passa.
        const ok = await entregas.marcarEntregue(match.id);
        if (!ok) return recusar(409, 'A entrega já foi enviada. Aguarde a aprovação do contratante.');

        if (req.file) {
            await db.query(
                `INSERT INTO mensagens
                    (match_id, remetente_id, conteudo, tipo, arquivo_nome, arquivo_path, arquivo_tamanho, arquivo_mime, entrega)
                 VALUES (?, ?, ?, 'arquivo', ?, ?, ?, ?, 1)`,
                [match.id, req.usuario.id, req.file.originalname,
                 req.file.originalname, req.file.filename, req.file.size, req.file.mimetype]
            );
        }
        const texto = [nota, link].filter(Boolean).join('\n');
        if (texto) {
            await db.query(
                'INSERT INTO mensagens (match_id, remetente_id, conteudo, entrega) VALUES (?, ?, ?, 1)',
                [match.id, req.usuario.id, texto]
            );
        }

        return res.status(201).json({
            mensagem: 'Entrega enviada! O contratante foi avisado.',
            status: 'entregue',
            dias_aprovacao_automatica: entregas.DIAS_APROVACAO_AUTOMATICA
        });
    } catch (err) {
        console.error('[matches/entregar]', err);
        return recusar(500, 'Erro ao enviar a entrega.');
    }
});

// POST /api/matches/:id/aprovar
// Só o CONTRATANTE, e só depois da entrega. Libera o valor ao freelancer
// e conclui o projeto.
router.post('/:id/aprovar', autenticar, async (req, res) => {
    try {
        const [[match]] = await db.query('SELECT * FROM matches WHERE id = ?', [req.params.id]);
        if (!match) return res.status(404).json({ erro: 'Match não encontrado.' });
        if (match.contratante_id !== req.usuario.id) {
            return res.status(403).json({ erro: 'Apenas o contratante pode aprovar a entrega.' });
        }
        if (match.status === 'concluido') {
            return res.status(409).json({ erro: 'Este projeto já foi concluído.' });
        }
        if (match.status !== 'entregue') {
            return res.status(409).json({ erro: 'Não há entrega para aprovar. Aguarde o freelancer enviar o projeto.' });
        }

        const ok = await entregas.finalizarMatch(match.id, { automatica: false });
        if (!ok) return res.status(409).json({ erro: 'Este projeto já foi concluído.' });

        return res.json({
            mensagem: 'Entrega aprovada! Valor liberado ao freelancer.',
            status: 'concluido',
            valor_repassado: Number(match.valor_repassado)
        });
    } catch (err) {
        console.error('[matches/aprovar]', err);
        return res.status(500).json({ erro: 'Erro ao aprovar a entrega.' });
    }
});

module.exports = router;
