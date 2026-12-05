// ============================================================
//  FreelaFree — Upload de arquivos do chat (multer)
//  utils/uploadAnexo.js
//  Usado pelos anexos do chat e pela entrega do projeto.
// ============================================================

const multer = require('multer');
const path   = require('path');
const fs     = require('fs');

const DESTINO = 'uploads/mensagens/';
fs.mkdirSync(DESTINO, { recursive: true });

const uploadAnexo = multer({
    storage: multer.diskStorage({
        destination: DESTINO,
        filename: (req, file, cb) => {
            const nome = `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`;
            cb(null, nome);
        }
    }),
    limits: { fileSize: 200 * 1024 * 1024 } // 200MB — precisa bater com MAX_ANEXO_MB do frontend
});

// Apaga o arquivo que o multer já gravou quando a requisição é recusada depois.
function descartarArquivo(file) {
    if (file && file.path) fs.unlink(file.path, () => {});
}

module.exports = { uploadAnexo, descartarArquivo };
