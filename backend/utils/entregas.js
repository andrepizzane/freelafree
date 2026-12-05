// ============================================================
//  FreelaFree — Pagamento retido e entrega do projeto
//  utils/entregas.js
//
//  Fluxo do match:
//    ativo -> pago_retido -> entregue -> concluido
//
//    pago_retido : contratante pagou; o valor fica retido pela plataforma
//    entregue    : freelancer enviou o projeto; aguardando aprovação
//    concluido   : contratante aprovou (ou passaram os dias sem resposta);
//                  valor liberado ao freelancer e projeto encerrado
//
//  Todas as transições usam UPDATE condicional (WHERE status = ...), então
//  webhook + polling + job rodando ao mesmo tempo nunca processam duas vezes.
// ============================================================

const db = require('../db/connection');
const { criarNotificacao } = require('./notificacoes');

// Dias sem resposta do contratante até a liberação automática.
// Pode ser trocado no .env (DIAS_APROVACAO_AUTOMATICA=7). 0 libera na hora (útil só em teste).
// O frontend (mensagens.html) mostra o mesmo número — mantenha os dois iguais.
const _dias = parseFloat(process.env.DIAS_APROVACAO_AUTOMATICA);
const DIAS_APROVACAO_AUTOMATICA = Number.isFinite(_dias) && _dias >= 0 ? _dias : 7;

const STATUS_PAGOS = ['pago_retido', 'entregue', 'concluido'];

const NOMES_METODO = { pix: 'Pix', transferencia: 'Transferência', boleto: 'Boleto', cartao: 'Cartão' };

function brl(v) {
    return 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
}

// Mensagem automática no chat. Sai em nome do contratante (mesmo padrão
// que já existia para o aviso de pagamento aprovado).
async function mensagemSistema(match, texto) {
    try {
        await db.query(
            'INSERT INTO mensagens (match_id, remetente_id, conteudo) VALUES (?, ?, ?)',
            [match.id, match.contratante_id, texto]
        );
    } catch (err) {
        console.error('[entregas] Falha ao criar mensagem automática:', err);
    }
}

// 1) Pagamento confirmado (Pix aprovado ou método simulado): valor fica RETIDO.
//    Retorna true só na primeira vez; chamadas repetidas não fazem nada.
async function reterPagamento(matchId, { valorTotal, taxa, valorRepassado, metodo }) {
    const [upd] = await db.query(
        `UPDATE matches
            SET status = 'pago_retido',
                valor_pago       = ?,
                taxa_plataforma  = ?,
                valor_repassado  = ?,
                metodo_pagamento = ?,
                pago_em          = NOW()
          WHERE id = ?
            AND status NOT IN ('pago_retido', 'entregue', 'concluido', 'cancelado')`,
        [valorTotal, taxa, valorRepassado, metodo, matchId]
    );
    if (!upd.affectedRows) return false;

    const [[match]] = await db.query('SELECT * FROM matches WHERE id = ?', [matchId]);
    const acordado = Number(valorRepassado);

    await mensagemSistema(match,
        `Pagamento confirmado via ${NOMES_METODO[metodo] || metodo} — valor retido pela FreelaFree até a aprovação da entrega.\n` +
        `Valor acordado na proposta: ${brl(acordado)}\n` +
        `Freelancer recebe (100%): ${brl(valorRepassado)}\n` +
        `Taxa FreelaFree (5%, paga pelo contratante): +${brl(taxa)}\n` +
        `Total desembolsado: ${brl(valorTotal)}`
    );

    await criarNotificacao(
        match.freelancer_id,
        'pagamento_retido',
        `Pagamento de ${brl(valorRepassado)} confirmado e retido. Envie o projeto para receber.`,
        'mensagens.html?match=' + match.id
    );
    return true;
}

// 2) Freelancer enviou a entrega. A mensagem com o arquivo/link é criada pela rota.
async function marcarEntregue(matchId) {
    const [upd] = await db.query(
        `UPDATE matches SET status = 'entregue', entregue_em = NOW()
          WHERE id = ? AND status = 'pago_retido'`,
        [matchId]
    );
    if (!upd.affectedRows) return false;

    const [[match]] = await db.query(
        `SELECT m.*, p.titulo AS projeto_titulo
           FROM matches m JOIN projetos p ON p.id = m.projeto_id WHERE m.id = ?`,
        [matchId]
    );
    await criarNotificacao(
        match.contratante_id,
        'entrega_recebida',
        `Entrega recebida em "${match.projeto_titulo}". Confira e aprove para liberar o pagamento.`,
        'mensagens.html?match=' + match.id
    );
    return true;
}

// 3) Contratante aprovou (automatica = false) ou o prazo venceu (automatica = true):
//    libera o valor, conclui o match e o projeto.
async function finalizarMatch(matchId, { automatica = false } = {}) {
    const [upd] = await db.query(
        `UPDATE matches
            SET status = 'concluido', liberado_em = NOW(), liberacao_automatica = ?
          WHERE id = ? AND status = 'entregue'`,
        [automatica ? 1 : 0, matchId]
    );
    if (!upd.affectedRows) return false;

    const [[match]] = await db.query('SELECT * FROM matches WHERE id = ?', [matchId]);
    await db.query('UPDATE projetos SET status = "concluido" WHERE id = ?', [match.projeto_id]);

    const valor = brl(match.valor_repassado);
    if (automatica) {
        await mensagemSistema(match,
            `Prazo de ${DIAS_APROVACAO_AUTOMATICA} dias sem resposta: entrega aprovada automaticamente. ` +
            `${valor} liberados ao freelancer. Projeto concluído.`);
        await criarNotificacao(match.contratante_id, 'entrega_aprovada_auto',
            `A entrega foi aprovada automaticamente após ${DIAS_APROVACAO_AUTOMATICA} dias e o pagamento foi liberado.`,
            'mensagens.html?match=' + match.id);
    } else {
        await mensagemSistema(match,
            `Entrega aprovada pelo contratante. ${valor} liberados ao freelancer. Projeto concluído.`);
    }
    await criarNotificacao(match.freelancer_id, 'pagamento_liberado',
        `Pagamento de ${valor} liberado — projeto concluído!`,
        'mensagens.html?match=' + match.id);
    return true;
}

// Job: libera as entregas paradas além do prazo. Roda ao subir o servidor
// e depois periodicamente (ver server.js).
async function liberarEntregasVencidas() {
    try {
        const minutos = Math.round(DIAS_APROVACAO_AUTOMATICA * 24 * 60);
        const [rows] = await db.query(
            `SELECT id FROM matches
              WHERE status = 'entregue'
                AND entregue_em IS NOT NULL
                AND entregue_em <= (NOW() - INTERVAL ${minutos} MINUTE)`
        );
        for (const r of rows) {
            const ok = await finalizarMatch(r.id, { automatica: true });
            if (ok) console.log(`[entregas] Match ${r.id} liberado automaticamente.`);
        }
    } catch (err) {
        console.error('[entregas] Falha no job de liberação automática:', err);
    }
}

module.exports = {
    DIAS_APROVACAO_AUTOMATICA,
    STATUS_PAGOS,
    reterPagamento,
    marcarEntregue,
    finalizarMatch,
    liberarEntregasVencidas,
};
