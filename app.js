/* =========================================
   CARRINHO DE COMPRAS v2 — app.js

   Formatos suportados (via ZXing):
     EAN-13, EAN-8, UPC-A, UPC-E,
     Code 128, Code 39, ITF-14, QR Code, Data Matrix

   APIs usadas:
     1. Open Food Facts  (gratuita, sem chave)
     2. UPCitemDB        (gratuita, sem chave — fallback)

   Armazenamento:
     localStorage → chave "mercado_banco_v2"
   ========================================= */

'use strict';

/* ==============================
   CONFIGURAÇÃO
   ============================== */

const STORAGE_KEY = 'mercado_banco_v2';
const DRAFTS_KEY = 'mercado_rascunhos_v1';

// Formatos de código suportados pelo ZXing
const BARCODE_FORMATS_ZXING = [
  'EAN_13', 'EAN_8', 'UPC_A', 'UPC_E',
  'CODE_128', 'CODE_39', 'CODE_93', 'CODABAR',
  'ITF', 'RSS_14', 'RSS_EXPANDED', 'QR_CODE', 'DATA_MATRIX'
];

const BARCODE_FORMATS_NATIVE = [
  'ean_13', 'ean_8', 'upc_a', 'upc_e',
  'code_128', 'code_39', 'code_93', 'codabar',
  'itf', 'qr_code', 'data_matrix'
];

const CAMERA_CONSTRAINTS = {
  audio: false,
  video: {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1280 },
    height: { ideal: 720 }
  }
};

const BASIC_CAMERA_CONSTRAINTS = {
  audio: false,
  video: { facingMode: 'environment' }
};

const SIMPLE_CAMERA_CONSTRAINTS = {
  audio: false,
  video: true
};

/* ==============================
   ESTADO
   ============================== */

let banco    = {};   // { [codigo]: { nome, preco, imagem?, marca?, origem } }
let carrinho = [];   // [{ id, cod, nome, preco, qtd, imagem?, origem }]
let rascunhos = [];  // [{ id, cod, nome, preco, imagem?, origem?, nfce? }]

let zxingReader  = null;   // instância ZXing
let cameraAtiva  = false;
let buscandoApi  = false;  // evita dupla chamada
let cameraStream = null;
let nativeDetector = null;
let nativeScanTimer = null;
let lendoCodigo = false;
let scanTarget = 'produto';

let firestoreDb = null;
let firestoreAuth = null;
let firestoreUser = null;
let firestoreReady = false;
let firestoreNoticeShown = false;
let unsubscribeProdutos = null;
let unsubscribeRascunhos = null;
let syncBancoTimer = null;
let syncRascunhosTimer = null;

/* ==============================
   PERSISTÊNCIA
   ============================== */

function saveBancoLocal() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(banco)); }
  catch (e) { console.warn('Erro ao salvar banco local:', e); }
}

function saveRascunhosLocal() {
  try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(rascunhos)); }
  catch (e) { console.warn('Erro ao salvar rascunhos local:', e); }
}

function loadBanco() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) banco = JSON.parse(raw);
  } catch (e) { banco = {}; }
}

function saveBanco() {
  saveBancoLocal();
  syncBancoToFirestoreDebounced();
}

function loadRascunhos() {
  try {
    const raw = localStorage.getItem(DRAFTS_KEY);
    if (raw) rascunhos = JSON.parse(raw);
  } catch (e) { rascunhos = []; }
}

function saveRascunhos() {
  saveRascunhosLocal();
  syncRascunhosToFirestoreDebounced();
}

function getMercadoFirebase() {
  return window.mercadoFirebase || {};
}

function userDocRef() {
  if (!firestoreDb || !firestoreUser) return null;
  return firestoreDb.collection('usuarios').doc(firestoreUser.uid);
}

function produtosRef() {
  const userRef = userDocRef();
  return userRef ? userRef.collection('produtos') : null;
}

function rascunhosRef() {
  const userRef = userDocRef();
  return userRef ? userRef.collection('rascunhos') : null;
}

function firestoreTimestamp() {
  return firebase.firestore.FieldValue.serverTimestamp();
}

function produtoFirestorePayload(cod, produto) {
  return {
    cod: String(cod || '').trim(),
    nome: String(produto?.nome || '').trim(),
    preco: Number(produto?.preco) || 0,
    imagem: String(produto?.imagem || '').trim(),
    origem: String(produto?.origem || 'manual').trim(),
    marca: String(produto?.marca || '').trim(),
    codigoAnterior: String(produto?.codigoAnterior || '').trim(),
    nfce: String(produto?.nfce || '').trim(),
    updatedAt: firestoreTimestamp()
  };
}

function rascunhoFirestorePayload(item) {
  return {
    id: String(item?.id || gerarId()),
    cod: String(item?.cod || '').trim(),
    nome: String(item?.nome || '').trim(),
    preco: Number(item?.preco) || 0,
    imagem: String(item?.imagem || '').trim(),
    origem: String(item?.origem || 'importacao').trim(),
    nfce: String(item?.nfce || '').trim(),
    ordem: Number(item?.ordem) || 0,
    updatedAt: firestoreTimestamp()
  };
}

function produtoFromFirestore(doc) {
  const data = doc.data() || {};
  return {
    nome: String(data.nome || ''),
    preco: Number(data.preco) || 0,
    imagem: String(data.imagem || ''),
    origem: String(data.origem || 'manual'),
    marca: String(data.marca || ''),
    codigoAnterior: String(data.codigoAnterior || ''),
    nfce: String(data.nfce || '')
  };
}

function rascunhoFromFirestore(doc) {
  const data = doc.data() || {};
  return {
    id: String(data.id || doc.id),
    cod: String(data.cod || ''),
    nome: String(data.nome || ''),
    preco: Number(data.preco) || 0,
    imagem: String(data.imagem || ''),
    origem: String(data.origem || 'importacao'),
    nfce: String(data.nfce || ''),
    ordem: Number(data.ordem) || 0
  };
}

async function commitInChunks(items, writer) {
  if (!firestoreDb || !items.length) return;

  for (let i = 0; i < items.length; i += 400) {
    const batch = firestoreDb.batch();
    items.slice(i, i + 400).forEach((item) => writer(batch, item));
    await batch.commit();
  }
}

async function syncBancoToFirestore() {
  const ref = produtosRef();
  if (!firestoreReady || !ref) return;

  const itens = Object.entries(banco)
    .filter(([cod, produto]) => cod && produto?.nome && Number(produto?.preco) > 0);

  try {
    await commitInChunks(itens, (batch, [cod, produto]) => {
      batch.set(ref.doc(String(cod)), produtoFirestorePayload(cod, produto), { merge: true });
    });
  } catch (err) {
    console.warn('Erro ao sincronizar produtos no Firestore:', err);
  }
}

async function syncRascunhosToFirestore() {
  const ref = rascunhosRef();
  if (!firestoreReady || !ref) return;

  const itens = rascunhos.filter((item) => item?.id && item?.nome);

  try {
    await commitInChunks(itens, (batch, item) => {
      batch.set(ref.doc(String(item.id)), rascunhoFirestorePayload(item), { merge: true });
    });
  } catch (err) {
    console.warn('Erro ao sincronizar rascunhos no Firestore:', err);
  }
}

function syncBancoToFirestoreDebounced() {
  if (!firestoreReady) return;
  clearTimeout(syncBancoTimer);
  syncBancoTimer = setTimeout(syncBancoToFirestore, 350);
}

function syncRascunhosToFirestoreDebounced() {
  if (!firestoreReady) return;
  clearTimeout(syncRascunhosTimer);
  syncRascunhosTimer = setTimeout(syncRascunhosToFirestore, 350);
}

function deleteProdutoFirestore(cod) {
  const ref = produtosRef();
  if (!firestoreReady || !ref || !cod) return;
  ref.doc(String(cod)).delete().catch((err) => console.warn('Erro ao remover produto no Firestore:', err));
}

function deleteRascunhoFirestore(id) {
  const ref = rascunhosRef();
  if (!firestoreReady || !ref || !id) return;
  ref.doc(String(id)).delete().catch((err) => console.warn('Erro ao remover rascunho no Firestore:', err));
}

async function deleteRascunhosFirestore(ids) {
  const ref = rascunhosRef();
  if (!firestoreReady || !ref || !ids.length) return;

  try {
    await commitInChunks(ids, (batch, id) => batch.delete(ref.doc(String(id))));
  } catch (err) {
    console.warn('Erro ao limpar rascunhos no Firestore:', err);
  }
}

function startFirestoreListeners() {
  const pRef = produtosRef();
  const rRef = rascunhosRef();
  if (!pRef || !rRef || unsubscribeProdutos || unsubscribeRascunhos) return;

  unsubscribeProdutos = pRef.onSnapshot((snapshot) => {
    let changed = false;
    snapshot.docChanges().forEach((change) => {
      if (change.type === 'removed') {
        delete banco[change.doc.id];
      } else {
        banco[change.doc.id] = produtoFromFirestore(change.doc);
      }
      changed = true;
    });

    if (changed) {
      saveBancoLocal();
      renderBanco();
    }
  }, (err) => console.warn('Listener de produtos falhou:', err));

  unsubscribeRascunhos = rRef.onSnapshot((snapshot) => {
    let changed = false;
    const mapa = new Map(rascunhos.map((item) => [item.id, item]));

    snapshot.docChanges().forEach((change) => {
      if (change.type === 'removed') {
        mapa.delete(change.doc.id);
      } else {
        const item = rascunhoFromFirestore(change.doc);
        mapa.set(item.id, item);
      }
      changed = true;
    });

    if (changed) {
      rascunhos = [...mapa.values()].sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
      saveRascunhosLocal();
      renderRascunhos();
    }
  }, (err) => console.warn('Listener de rascunhos falhou:', err));
}

function waitForAuthUser(auth) {
  return new Promise((resolve) => {
    let unsub = () => {};
    const timer = setTimeout(() => {
      unsub();
      resolve(auth.currentUser || null);
    }, 800);

    unsub = auth.onAuthStateChanged((user) => {
      clearTimeout(timer);
      unsub();
      resolve(user || null);
    });
  });
}

async function initFirestoreSync() {
  const mf = getMercadoFirebase();
  if (!mf.db || !mf.auth) {
    console.warn('Firestore/Auth nao carregado. Usando apenas localStorage.');
    return;
  }

  firestoreDb = mf.db;
  firestoreAuth = mf.auth;

  try {
    let user = await waitForAuthUser(firestoreAuth);
    if (!user) {
      const cred = await firestoreAuth.signInAnonymously();
      user = cred.user;
    }

    firestoreUser = user;
    firestoreReady = true;

    await Promise.all([syncBancoToFirestore(), syncRascunhosToFirestore()]);
    startFirestoreListeners();

    if (!firestoreNoticeShown) {
      firestoreNoticeShown = true;
      toast('Banco conectado ao Firestore');
    }
  } catch (err) {
    firestoreReady = false;
    const precisaAtivarAnonimo = err?.code === 'auth/operation-not-allowed';
    console.warn('Firestore indisponivel. Mantendo localStorage:', err);
    toast(precisaAtivarAnonimo ? 'Ative login anonimo no Firebase Auth' : 'Firestore indisponivel, salvando local');
  }
}

/* ==============================
   UTILITÁRIOS
   ============================== */

function fmtBRL(v) {
  return Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function gerarId() {
  return Date.now() + '_' + Math.random().toString(36).slice(2, 7);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;')
    .replace(/'/g,'&#39;');
}

function escapeCod(c) {
  return String(c).replace(/\\/g,'\\\\').replace(/'/g,"\\'");
}

function limparMetadadosTemporarios(inputEl) {
  inputEl.dataset.tmpImagem = '';
  inputEl.dataset.tmpOrigem = '';
  inputEl.dataset.tmpMarca  = '';
  inputEl.dataset.tmpCodigoAnterior = '';
  inputEl.dataset.tmpCodigoAlterado = '';
}

function urlImagemValida(url) {
  return !url || /^https?:\/\//i.test(String(url).trim());
}

function precoDeTexto(valor) {
  if (valor === undefined || valor === null) return 0;
  const texto = String(valor).trim();
  const match = texto.match(/(?:R\$\s*)?(\d{1,6}(?:[.,]\d{2}))/);
  if (!match) return 0;
  return parseFloat(match[1].replace(/\./g, '').replace(',', '.')) || 0;
}

function extrairUrl(texto) {
  return String(texto || '').match(/https?:\/\/\S+/i)?.[0]?.replace(/[),.;]+$/, '') || '';
}

function extrairCodigo(texto) {
  return String(texto || '').match(/\b\d{8,14}\b/)?.[0] || '';
}

function extrairChaveNfce(texto) {
  const valor = decodeURIComponent(String(texto || ''));
  return valor.match(/\d{44}/)?.[0] || '';
}

function resumoChaveNfce(chave) {
  const limpa = extrairChaveNfce(chave);
  return limpa ? `${limpa.slice(0, 4)}...${limpa.slice(-8)}` : '';
}

function limparNomeImportado(nome) {
  return String(nome || '')
    .replace(/https?:\/\/\S+/ig, '')
    .replace(/\d{44}/g, '')
    .replace(/\b\d{8,14}\b/g, '')
    .replace(/(?:R\$\s*)?\d{1,6}(?:[.,]\d{2})\s*$/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[;,\-\s]+|[;,\-\s]+$/g, '')
    .trim();
}

function parseLinhaImportacao(linha, origemLote) {
  const raw = String(linha || '').trim();
  if (!raw) return null;

  const lower = normalizarTextoProduto(raw);
  if (/^(cod|codigo|ean|gtin|nome|produto|preco|valor)/.test(lower)) return null;
  if (extrairChaveNfce(raw) && !precoDeTexto(raw) && !raw.includes(';') && !raw.includes('\t')) return null;

  const separador = raw.includes('\t')
    ? '\t'
    : raw.includes(';')
      ? ';'
      : raw.split(',').length >= 3
        ? ','
        : '';
  let cod = '';
  let nome = '';
  let preco = 0;
  let imagem = extrairUrl(raw);

  if (separador) {
    const cols = raw.split(separador).map((col) => col.trim()).filter(Boolean);
    const codeIndex = cols.findIndex((col) => /^\d{8,14}$/.test(col));
    let priceIndex = -1;
    cols.forEach((col, idx) => {
      if (precoDeTexto(col) > 0) priceIndex = idx;
    });
    const imageIndex = cols.findIndex((col) => /^https?:\/\//i.test(col));

    cod = codeIndex >= 0 ? cols[codeIndex] : extrairCodigo(raw);
    preco = priceIndex >= 0 ? precoDeTexto(cols[priceIndex]) : precoDeTexto(raw);
    imagem = imageIndex >= 0 ? cols[imageIndex] : imagem;
    nome = cols
      .filter((_, idx) => idx !== codeIndex && idx !== priceIndex && idx !== imageIndex)
      .join(' ')
      .trim();
  } else {
    cod = extrairCodigo(raw);
    preco = precoDeTexto(raw);
    nome = limparNomeImportado(raw);
  }

  nome = limparNomeImportado(nome);
  if (!nome && !cod) return null;

  return {
    id: gerarId(),
    cod,
    nome: nome || 'Produto importado',
    preco,
    imagem,
    origem: origemLote ? 'NFC-e / importacao' : 'importacao',
    nfce: origemLote || ''
  };
}

function parseImportacao(texto, origemLote) {
  let ordem = 1;
  return String(texto || '')
    .split(/\r?\n/)
    .map((linha) => parseLinhaImportacao(linha, origemLote))
    .filter(Boolean)
    .map((item) => ({ ...item, ordem: ordem++ }));
}

const PRECO_ETIQUETA_REGEX = /(?:R\s?\$|\$)?\s*(\d{1,3}(?:\.\d{3})*|\d{1,5})\s*[,.]\s*(\d{2})/gi;

function extrairPrecosEtiqueta(texto) {
  PRECO_ETIQUETA_REGEX.lastIndex = 0;
  return [...String(texto || '').matchAll(PRECO_ETIQUETA_REGEX)]
    .map((match) => {
      const inteiro = match[1].replace(/\./g, '');
      const preco = parseFloat(`${inteiro}.${match[2]}`);
      return {
        preco,
        raw: match[0],
        index: match.index || 0,
        temMoeda: /R\s?\$|\$/i.test(match[0])
      };
    })
    .filter((item) => item.preco > 0 && item.preco < 100000);
}

function limparNomeEtiqueta(texto) {
  PRECO_ETIQUETA_REGEX.lastIndex = 0;
  const semPreco = String(texto || '').replace(PRECO_ETIQUETA_REGEX, ' ');
  const limpo = semPreco
    .replace(/\b(oferta|promocao|promo|preco|cada|unidade|validade|super|mercado|atacado|varejo)\b/ig, ' ')
    .replace(/\b(RS|R\$|UN|UND|KG|G|ML|L)\b/ig, ' ')
    .replace(/[|_*#=~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-zÀ-ÿ0-9]+|[^A-Za-zÀ-ÿ0-9]+$/g, '')
    .trim();

  const normal = normalizarTextoProduto(limpo);
  if (!normal || /^(oferta|promocao|promo|preco|cada|unidade|validade|kg|un|und)$/.test(normal)) return '';
  return limpo;
}

function linhasEtiquetaComPosicao(texto) {
  let cursor = 0;
  return String(texto || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((raw) => {
      const start = cursor;
      cursor += raw.length + 1;
      return { raw, start, end: start + raw.length };
    });
}

function escolherNomeEtiqueta(texto, precoInfo) {
  const linhas = linhasEtiquetaComPosicao(texto);
  const linhaPreco = linhas.findIndex((linha) => precoInfo.index >= linha.start && precoInfo.index <= linha.end);

  if (linhaPreco >= 0) {
    const mesmaLinha = limparNomeEtiqueta(linhas[linhaPreco].raw);
    if (mesmaLinha.length >= 3) return mesmaLinha;

    const candidatos = [];
    for (let idx = Math.max(0, linhaPreco - 3); idx <= Math.min(linhas.length - 1, linhaPreco + 2); idx++) {
      if (idx === linhaPreco) continue;
      const nome = limparNomeEtiqueta(linhas[idx].raw);
      if (nome.length >= 3) candidatos.push({ nome, distancia: Math.abs(idx - linhaPreco), antes: idx < linhaPreco });
    }

    candidatos.sort((a, b) => a.distancia - b.distancia || (a.antes === b.antes ? 0 : a.antes ? -1 : 1));
    if (candidatos[0]) return candidatos[0].nome;
  }

  const antesDoPreco = String(texto || '').slice(Math.max(0, precoInfo.index - 90), precoInfo.index);
  const partes = antesDoPreco.split(/\r?\n/).map(limparNomeEtiqueta).filter(Boolean);
  return partes.at(-1) || '';
}

function parseEtiquetaPreco(texto) {
  const precos = extrairPrecosEtiqueta(texto);
  if (!precos.length) return null;

  const comMoeda = precos.filter((item) => item.temMoeda);
  const precoInfo = (comMoeda.length ? comMoeda : precos).at(-1);
  const nome = escolherNomeEtiqueta(texto, precoInfo);

  return {
    nome: nome || 'Produto da etiqueta',
    preco: precoInfo.preco,
    texto: String(texto || '').trim()
  };
}

function encontrarProdutoBancoPorNome(nome) {
  const tokensNome = tokensProduto(nome);
  if (tokensNome.length < 2) return null;

  let melhor = null;
  Object.entries(banco).forEach(([cod, produto]) => {
    const tokensBanco = tokensProduto(`${produto.nome || ''} ${produto.marca || ''}`);
    if (!tokensBanco.length) return;

    const comuns = tokensNome.filter((token) => tokensBanco.includes(token)).length;
    if (comuns < 2) return;

    const cobertura = comuns / tokensNome.length;
    const precisao = comuns / tokensBanco.length;
    const score = cobertura * 0.7 + precisao * 0.3;
    if (!melhor || score > melhor.score) melhor = { cod, produto, score };
  });

  return melhor && melhor.score >= 0.58 ? melhor : null;
}

function textoPdfPorLinhas(textContent) {
  const itens = textContent.items
    .map((item) => ({
      text: String(item.str || '').trim(),
      x: item.transform?.[4] || 0,
      y: item.transform?.[5] || 0
    }))
    .filter((item) => item.text);

  itens.sort((a, b) => Math.abs(b.y - a.y) > 3 ? b.y - a.y : a.x - b.x);

  const linhas = [];
  itens.forEach((item) => {
    const ultima = linhas[linhas.length - 1];
    if (!ultima || Math.abs(ultima.y - item.y) > 3) {
      linhas.push({ y: item.y, partes: [item.text] });
    } else {
      ultima.partes.push(item.text);
    }
  });

  return linhas.map((linha) => linha.partes.join(' ').replace(/\s+/g, ' ').trim()).join('\n');
}

async function extrairTextoPdf(file) {
  const pdfLib = window.pdfjsLib || globalThis.pdfjsLib;
  if (!pdfLib) {
    throw new Error('PDF.js nao carregou. Verifique a conexao e recarregue a pagina.');
  }

  if (!pdfLib.GlobalWorkerOptions.workerSrc) {
    pdfLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const data = new Uint8Array(await file.arrayBuffer());
  let pdf;
  try {
    pdf = await pdfLib.getDocument({ data }).promise;
  } catch (err) {
    pdf = await pdfLib.getDocument({ data, disableWorker: true }).promise;
  }
  const paginas = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    paginas.push(textoPdfPorLinhas(textContent));
  }

  return paginas.join('\n').trim();
}

let _toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function setHint(tipo, html) {
  const el = document.getElementById('hint');
  if (!tipo) { el.style.display = 'none'; return; }
  el.className = 'hint ' + tipo;
  el.innerHTML = html;
  el.style.display = 'block';
}

function setImportStatus(tipo, html) {
  const el = document.getElementById('import-status');
  if (!el) return;
  if (!tipo) { el.style.display = 'none'; return; }
  el.className = 'import-status ' + tipo;
  el.innerHTML = html;
  el.style.display = 'block';
}

function setLoading(show, msg = 'Buscando produto...') {
  const ov = document.getElementById('loading-overlay');
  document.getElementById('loading-msg').textContent = msg;
  ov.style.display = show ? 'flex' : 'none';
}

function getCameraSupportMessage() {
  if (location.protocol === 'file:') {
    return 'A camera nao funciona abrindo o index.html direto. Use o site publicado no Firebase ou rode em http://localhost.';
  }

  if (!window.isSecureContext) {
    return 'A camera exige HTTPS ou localhost. Abra pelo Firebase Hosting ou por http://localhost.';
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return 'Este navegador nao liberou acesso a camera. Tente Chrome/Edge atualizado e confira as permissoes.';
  }

  return '';
}

function getCameraErrorMessage(err) {
  if (!err) return 'Nao foi possivel acessar a camera.';

  if (String(err.message || '').includes('Nenhum leitor de codigo de barras')) {
    return 'Nenhum leitor de codigo de barras ficou disponivel neste navegador. Recarregue a pagina ou tente Chrome/Edge atualizado.';
  }

  if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
    return 'Permita o uso da camera no navegador e tente novamente.';
  }

  if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
    return 'Nenhuma camera foi encontrada neste dispositivo.';
  }

  if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
    return 'A camera esta em uso por outro aplicativo. Feche outros apps e tente novamente.';
  }

  if (err.name === 'OverconstrainedError' || err.name === 'ConstraintNotSatisfiedError') {
    return 'Nao foi possivel selecionar a camera traseira. Tente novamente ou use outra camera.';
  }

  return 'Nao foi possivel acessar a camera. Verifique as permissoes do navegador.';
}

async function getVideoInputDevices(reader) {
  if (reader && typeof reader.listVideoInputDevices === 'function') {
    return reader.listVideoInputDevices().catch(() => []);
  }

  if (typeof ZXing !== 'undefined' &&
      ZXing.BrowserCodeReader &&
      typeof ZXing.BrowserCodeReader.listVideoInputDevices === 'function') {
    return ZXing.BrowserCodeReader.listVideoInputDevices().catch(() => []);
  }

  if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    return devices.filter((device) => device.kind === 'videoinput');
  }

  return [];
}

function isBackCameraLabel(label) {
  return /(back|rear|environment|traseira|tras|posterior)/i.test(label || '');
}

function getZxingFormatValues() {
  if (typeof ZXing === 'undefined' || !ZXing.BarcodeFormat) return [];
  return BARCODE_FORMATS_ZXING
    .map((format) => ZXing.BarcodeFormat[format])
    .filter((format) => format !== undefined && format !== null);
}

function createZxingReader() {
  if (typeof ZXing === 'undefined' || typeof ZXing.BrowserMultiFormatReader !== 'function') {
    return null;
  }

  const hints = new Map();
  const hintTypes = ZXing.DecodeHintType || {};
  const possibleFormatsKey = hintTypes.POSSIBLE_FORMATS;
  const formats = getZxingFormatValues();

  if (typeof possibleFormatsKey !== 'undefined' && formats.length) {
    hints.set(possibleFormatsKey, formats);
  }

  if (typeof hintTypes.TRY_HARDER !== 'undefined') {
    hints.set(hintTypes.TRY_HARDER, true);
  }

  try {
    return new ZXing.BrowserMultiFormatReader(hints, 250);
  } catch (err) {
    console.warn('ZXing iniciou sem hints personalizados:', err);
    return new ZXing.BrowserMultiFormatReader();
  }
}

async function createNativeBarcodeDetector() {
  const Detector = window.BarcodeDetector;
  if (typeof Detector !== 'function') return null;

  try {
    let formats = BARCODE_FORMATS_NATIVE;
    if (typeof Detector.getSupportedFormats === 'function') {
      const supported = await Detector.getSupportedFormats().catch(() => []);
      if (supported.length) {
        formats = formats.filter((format) => supported.includes(format));
      }
    }

    if (!formats.length) return null;
    return new Detector({ formats });
  } catch (err) {
    try {
      return new Detector();
    } catch (fallbackErr) {
      return null;
    }
  }
}

function buildCameraConstraints(device) {
  if (!device?.deviceId) return CAMERA_CONSTRAINTS;

  return {
    ...CAMERA_CONSTRAINTS,
    video: {
      ...CAMERA_CONSTRAINTS.video,
      deviceId: { exact: device.deviceId }
    }
  };
}

async function getPreferredCameraDevice(reader) {
  const devices = await getVideoInputDevices(reader);
  return devices.find((device) => isBackCameraLabel(device.label)) || null;
}

async function openCameraStream(preferredDevice) {
  const attempts = [
    buildCameraConstraints(preferredDevice),
    CAMERA_CONSTRAINTS,
    BASIC_CAMERA_CONSTRAINTS,
    SIMPLE_CAMERA_CONSTRAINTS
  ];
  let firstError = null;

  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      firstError ||= err;
    }
  }

  throw firstError || new Error('Nao foi possivel abrir a camera.');
}

async function maybeSwitchToRearCamera(stream, reader) {
  const currentTrack = stream.getVideoTracks()[0];
  const currentLabel = currentTrack?.label || '';
  const currentDeviceId = currentTrack?.getSettings?.().deviceId;

  if (isBackCameraLabel(currentLabel)) return stream;

  const preferredDevice = await getPreferredCameraDevice(reader);
  if (!preferredDevice?.deviceId || preferredDevice.deviceId === currentDeviceId) {
    return stream;
  }

  try {
    const rearStream = await navigator.mediaDevices.getUserMedia(buildCameraConstraints(preferredDevice));
    stream.getTracks().forEach((track) => track.stop());
    return rearStream;
  } catch (err) {
    return stream;
  }
}

async function tuneCameraTrack(stream) {
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.getCapabilities !== 'function' || typeof track.applyConstraints !== 'function') {
    return;
  }

  const capabilities = track.getCapabilities();
  const advanced = {};
  if (Array.isArray(capabilities.focusMode) && capabilities.focusMode.includes('continuous')) {
    advanced.focusMode = 'continuous';
  }

  if (Object.keys(advanced).length) {
    try {
      await track.applyConstraints({ advanced: [advanced] });
    } catch (err) {}
  }
}

function waitForVideoReady(videoEl) {
  if (videoEl.readyState >= 2 && videoEl.videoWidth) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      videoEl.removeEventListener('loadedmetadata', finish);
      videoEl.removeEventListener('canplay', finish);
      resolve();
    };

    videoEl.addEventListener('loadedmetadata', finish);
    videoEl.addEventListener('canplay', finish);
    setTimeout(finish, 1200);
  });
}

async function attachStreamToVideo(videoEl, stream) {
  videoEl.muted = true;
  videoEl.playsInline = true;
  videoEl.srcObject = stream;
  await videoEl.play();
  await waitForVideoReady(videoEl);
}

function normalizarCodigoLido(result) {
  if (!result) return '';
  const value = typeof result.getText === 'function' ? result.getText() : result.rawValue;
  return String(value ?? '').trim();
}

function onBarcodeDetected(result) {
  const codigo = typeof result === 'string' ? result.trim() : normalizarCodigoLido(result);
  if (!codigo || lendoCodigo) return;

  lendoCodigo = true;
  fecharCamera();

  if (scanTarget === 'nfce') {
    const chave = extrairChaveNfce(codigo);
    const origemEl = document.getElementById('import-origem');
    if (origemEl) origemEl.value = chave || codigo;
    setImportStatus(chave ? 'ok' : 'info',
      chave
        ? `Chave da NFC-e lida: <strong>${escapeHtml(resumoChaveNfce(chave))}</strong>. Cole os itens da nota para criar rascunhos, ou use o backend Firebase para buscar automaticamente.`
        : 'QR lido. Se ele for da NFC-e, cole os itens da nota para criar rascunhos.'
    );
    toast(chave ? 'Chave da NFC-e lida' : 'QR da NFC-e lido');
    lendoCodigo = false;
    return;
  }

  document.getElementById('inp-cod').value = codigo;
  Promise.resolve(onCodigoInput(codigo)).finally(() => { lendoCodigo = false; });
}

function startNativeBarcodeLoop(detector, videoEl) {
  nativeDetector = detector;

  const scan = async () => {
    if (!cameraAtiva || nativeDetector !== detector) return;

    try {
      if (videoEl.readyState >= 2 && videoEl.videoWidth) {
        const results = await detector.detect(videoEl);
        if (results && results.length) {
          onBarcodeDetected(results[0]);
          return;
        }
      }
    } catch (err) {}

    if (cameraAtiva && nativeDetector === detector) {
      nativeScanTimer = setTimeout(scan, 220);
    }
  };

  nativeScanTimer = setTimeout(scan, 120);
  return true;
}

async function startZxingDecode(reader, stream, videoEl) {
  if (!reader) return false;

  const callback = (result) => {
    if (result) onBarcodeDetected(result);
  };

  if (typeof reader.decodeFromStream === 'function') {
    await reader.decodeFromStream(stream, videoEl, callback);
    return true;
  }

  if (typeof reader.decodeFromVideoElementContinuously === 'function') {
    reader.decodeFromVideoElementContinuously(videoEl, callback);
    return true;
  }

  if (typeof reader.decodeFromVideoElement === 'function') {
    const decodeOnce = () => {
      if (!cameraAtiva || zxingReader !== reader) return;
      reader.decodeFromVideoElement(videoEl)
        .then(callback)
        .catch(() => {
          if (cameraAtiva && zxingReader === reader) setTimeout(decodeOnce, 250);
        });
    };
    decodeOnce();
    return true;
  }

  return false;
}

function stopCameraStream() {
  if (nativeScanTimer) {
    clearTimeout(nativeScanTimer);
    nativeScanTimer = null;
  }

  nativeDetector = null;

  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
  }

  ['video-scanner', 'nfce-video-scanner'].forEach((id) => {
    const videoEl = document.getElementById(id);
    if (videoEl) {
      try { videoEl.pause(); } catch (e) {}
      videoEl.srcObject = null;
      videoEl.removeAttribute('src');
    }
  });
}

/* ==============================
   TABS
   ============================== */

function switchTab(tab) {
  document.querySelectorAll('.tab').forEach((t, i) => {
    const nomes = ['carrinho', 'banco', 'importar'];
    const ativo = nomes[i] === tab;
    t.classList.toggle('active', ativo);
    t.setAttribute('aria-selected', String(ativo));
  });
  document.querySelectorAll('.panel').forEach((p, i) => {
    p.classList.toggle('active', ['panel-carrinho','panel-importar','panel-banco'][i] === 'panel-' + tab);
  });
  if (tab === 'banco') renderBanco();
  if (tab === 'importar') renderRascunhos();
}

/* ==============================
   CAMERA - LEITORES
   ============================== */

function getCameraUi(mode = scanTarget) {
  if (mode === 'nfce') {
    return {
      area: document.getElementById('nfce-camera-area'),
      btn: document.getElementById('btn-nfce-camera'),
      videoEl: document.getElementById('nfce-video-scanner')
    };
  }

  return {
    area: document.getElementById('camera-area'),
    btn: document.getElementById('btn-camera'),
    videoEl: document.getElementById('video-scanner')
  };
}

async function toggleCamera(mode = 'produto') {
  if (cameraAtiva) { fecharCamera(); return; }
  await abrirCamera(mode);
}

async function toggleNfceCamera() {
  await toggleCamera('nfce');
}

async function abrirCamera(mode = 'produto') {
  scanTarget = mode;
  const { area, btn, videoEl } = getCameraUi(mode);
  const supportMessage = getCameraSupportMessage();

  if (supportMessage) {
    toast(supportMessage);
    if (mode === 'nfce') {
      setImportStatus('warn', supportMessage);
    } else {
      setHint('new', supportMessage);
    }
    return;
  }

  const nativeAvailable = typeof window.BarcodeDetector === 'function';
  const zxingAvailable = typeof ZXing !== 'undefined' && typeof ZXing.BrowserMultiFormatReader === 'function';

  if (!nativeAvailable && !zxingAvailable) {
    const msg = 'Leitor de codigo de barras nao carregou. Verifique a conexao e recarregue a pagina.';
    toast(msg);
    if (mode === 'nfce') {
      setImportStatus('warn', msg);
    } else {
      setHint('new', msg);
    }
    return;
  }

  area.style.display = 'block';
  btn.classList.add('active');
  cameraAtiva = true;

  try {
    zxingReader = createZxingReader();
    const preferredDevice = await getPreferredCameraDevice(zxingReader);

    cameraStream = await openCameraStream(preferredDevice);
    cameraStream = await maybeSwitchToRearCamera(cameraStream, zxingReader);
    await tuneCameraTrack(cameraStream);
    await attachStreamToVideo(videoEl, cameraStream);

    const activeDecoders = [];
    const detector = await createNativeBarcodeDetector();
    if (detector) {
      startNativeBarcodeLoop(detector, videoEl);
      activeDecoders.push('native');
    }

    if (zxingReader) {
      try {
        if (await startZxingDecode(zxingReader, cameraStream, videoEl)) {
          activeDecoders.push('zxing');
        }
      } catch (zxingErr) {
        console.warn('ZXing nao iniciou:', zxingErr);
        try { zxingReader.reset(); } catch (e) {}
        zxingReader = null;
      }
    }

    if (!activeDecoders.length) {
      throw new Error('Nenhum leitor de codigo de barras disponivel.');
    }

  } catch (err) {
    const msg = getCameraErrorMessage(err);
    console.error('Erro camera:', err);
    toast(msg);
    setHint('new', msg);
    fecharCamera();
  }
}

function fecharCamera() {
  if (zxingReader) {
    try { zxingReader.reset(); } catch (e) {}
    zxingReader = null;
  }
  stopCameraStream();
  ['produto', 'nfce'].forEach((mode) => {
    const { area, btn } = getCameraUi(mode);
    if (area) area.style.display = 'none';
    if (btn) btn.classList.remove('active');
  });
  cameraAtiva = false;
}

/* ==============================
   VALIDAÇÃO DE CÓDIGO DE BARRAS
   ============================== */

/**
 * Verifica dígito verificador EAN-13 / EAN-8.
 * Retorna true se válido.
 */
function validarEAN(codigo) {
  if (!/^\d+$/.test(codigo)) return false;
  const len = codigo.length;
  if (len !== 8 && len !== 13) return false;

  let soma = 0;
  for (let i = 0; i < len - 1; i++) {
    const d = parseInt(codigo[i]);
    soma += (i % 2 === 0 && len === 13) ? d : (i % 2 !== 0 && len === 13) ? d * 3 : (i % 2 === 0) ? d * 3 : d;
  }
  // EAN-8 usa paridade inversa
  if (len === 8) {
    soma = 0;
    for (let i = 0; i < 7; i++) soma += parseInt(codigo[i]) * (i % 2 === 0 ? 3 : 1);
  }
  const check = (10 - (soma % 10)) % 10;
  return check === parseInt(codigo[len - 1]);
}

/**
 * Detecta tipo do código de barras pelo comprimento/padrão.
 */
function detectarTipo(codigo) {
  if (/^\d{13}$/.test(codigo)) return 'EAN-13';
  if (/^\d{8}$/.test(codigo))  return 'EAN-8';
  if (/^\d{12}$/.test(codigo)) return 'UPC-A';
  if (/^\d{6,8}$/.test(codigo) && codigo.length <= 8) return 'UPC-E';
  if (/^\d{14}$/.test(codigo)) return 'ITF-14';
  if (/^[A-Z0-9\-\.\ \$\/\+\%]+$/.test(codigo)) return 'Code 39';
  return 'Code 128 / Outro';
}

function primeiraUrlImagem(...valores) {
  const urls = valores.flatMap((valor) => {
    if (!valor) return [];
    if (Array.isArray(valor)) return valor;
    if (typeof valor === 'object') return Object.values(valor);
    return [valor];
  });

  return urls
    .map((url) => String(url || '').trim())
    .find((url) => /^https?:\/\//i.test(url)) || '';
}

function imagemOpenFoodFacts(p) {
  const front = p.selected_images?.front || {};
  return primeiraUrlImagem(
    p.image_front_small_url,
    p.image_front_url,
    p.image_front_thumb_url,
    p.image_small_url,
    p.image_url,
    p.image_thumb_url,
    front.display,
    front.small,
    front.thumb
  );
}

const STOPWORDS_PRODUTO = new Set([
  'com', 'sem', 'para', 'por', 'das', 'dos', 'uma', 'uns', 'nas', 'nos',
  'produto', 'marca', 'tipo', 'sabor', 'tradicional'
]);

function normalizarTextoProduto(texto) {
  return String(texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokensProduto(texto) {
  return [...new Set(normalizarTextoProduto(texto)
    .split(/\s+/)
    .filter((token) => token.length > 2 && !STOPWORDS_PRODUTO.has(token)))];
}

function marcaBate(encontrado, salvo) {
  const marca = normalizarTextoProduto(encontrado.marca);
  if (!marca) return false;

  const textoSalvo = normalizarTextoProduto(`${salvo.nome || ''} ${salvo.marca || ''}`);
  return marca.split(/\s+/).filter((token) => token.length > 2).some((token) => textoSalvo.includes(token));
}

function encontrarProdutoParecido(encontrado, novoCod) {
  const tokensNovo = tokensProduto(`${encontrado.nome || ''} ${encontrado.marca || ''}`);
  if (!tokensNovo.length) return null;

  let melhor = null;
  Object.entries(banco).forEach(([cod, produto]) => {
    if (cod === novoCod) return;

    const tokensSalvo = tokensProduto(`${produto.nome || ''} ${produto.marca || ''}`);
    if (!tokensSalvo.length) return;

    const repetidos = tokensNovo.filter((token) => tokensSalvo.includes(token));
    const base = Math.min(tokensNovo.length, tokensSalvo.length) || 1;
    const overlap = repetidos.length / base;
    const mesmaMarca = marcaBate(encontrado, produto);
    const mesmoPrefixo = /^\d+$/.test(cod) && /^\d+$/.test(novoCod) && cod.slice(0, 7) === novoCod.slice(0, 7);
    const score = overlap + (mesmaMarca ? 0.25 : 0) + (mesmoPrefixo ? 0.08 : 0);
    const confiavel = repetidos.length >= 2 || (mesmaMarca && repetidos.length >= 1);

    if (confiavel && score >= 0.62 && (!melhor || score > melhor.score)) {
      melhor = { cod, produto, score, tokens: repetidos };
    }
  });

  return melhor;
}

/* ==============================
   BUSCA EM APIs
   ============================== */

/**
 * Consulta Open Food Facts (principal — gratuito, sem chave).
 * Cobre EAN-13 e EAN-8 de produtos alimentícios.
 */
async function buscarOpenFoodFacts(codigo) {
  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${codigo}.json`;
    const res  = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.status !== 1 || !data.product) return null;

    const p = data.product;
    return {
      nome:    p.product_name_pt || p.product_name || p.product_name_en || '',
      marca:   p.brands || '',
      imagem:  imagemOpenFoodFacts(p),
      origem:  'Open Food Facts'
    };
  } catch (e) {
    return null;
  }
}

/**
 * Consulta UPCitemDB (fallback — EAN-13, UPC-A).
 * Plano gratuito: 100 req/dia.
 */
async function buscarUPCitemDB(codigo) {
  try {
    const url = `https://api.upcitemdb.com/prod/trial/lookup?upc=${codigo}`;
    const res  = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.items || !data.items.length) return null;

    const item = data.items[0];
    return {
      nome:   item.title || '',
      marca:  item.brand || '',
      imagem: (item.images && item.images[0]) || '',
      origem: 'UPCitemDB'
    };
  } catch (e) {
    return null;
  }
}

/**
 * Tenta as APIs em sequência e retorna o primeiro resultado.
 */
async function buscarNasAPIs(codigo) {
  let resultado = await buscarOpenFoodFacts(codigo);
  if (resultado && resultado.nome) return resultado;
  resultado = await buscarUPCitemDB(codigo);
  return resultado;
}

/* ==============================
   HANDLER DE INPUT DO CÓDIGO
   ============================== */

async function onCodigoInput(codigoParam) {
  const inputEl = document.getElementById('inp-cod');
  const nomEl   = document.getElementById('inp-nom');
  const prcEl   = document.getElementById('inp-prc');
  const imgEl   = document.getElementById('inp-img');
  const cod     = codigoParam ?? inputEl.value.trim();

  // Resetar campos se código vazio
  if (!cod) {
    nomEl.value = ''; prcEl.value = ''; imgEl.value = '';
    nomEl.readOnly = false; prcEl.readOnly = false;
    limparMetadadosTemporarios(inputEl);
    setHint(null);
    return;
  }

  // 1 — Verifica no banco local primeiro
  if (banco[cod]) {
    const p = banco[cod];
    nomEl.value    = p.nome;
    prcEl.value    = p.preco;
    nomEl.readOnly = true;
    prcEl.readOnly = false;
    prcEl.focus();
    inputEl.dataset.tmpImagem  = p.imagem  || '';
    inputEl.dataset.tmpOrigem  = p.origem  || 'manual';
    inputEl.dataset.tmpMarca   = p.marca   || '';
    inputEl.dataset.tmpCodigoAnterior = '';
    inputEl.dataset.tmpCodigoAlterado = '';
    imgEl.value = p.imagem || '';
    setHint('found',
      `<i class="ti ti-check" style="vertical-align:-2px"></i>
       Encontrado no banco local: <strong>${escapeHtml(p.nome)}</strong> — ${fmtBRL(p.preco)}.
       Se o preço mudou, ajuste antes de adicionar.`
    );
    return;
  }

  // 2 — Código suficientemente longo para consultar API
  const tipo = detectarTipo(cod);
  if (cod.length >= 8 && !buscandoApi) {
    setHint('lookup',
      `<i class="ti ti-cloud-search" style="vertical-align:-2px"></i>
       Consultando base de dados para ${tipo}... aguarde.`
    );
    buscandoApi = true;
    setLoading(true, `Buscando ${tipo} nas bases de dados...`);

    try {
      const encontrado = await buscarNasAPIs(cod);
      if (encontrado && encontrado.nome) {
        const parecido = encontrarProdutoParecido(encontrado, cod);

        if (parecido) {
          const produtoSalvo = parecido.produto;
          const imagem = encontrado.imagem || produtoSalvo.imagem || '';

          nomEl.value    = produtoSalvo.nome || encontrado.nome;
          prcEl.value    = produtoSalvo.preco || '';
          nomEl.readOnly = false;
          prcEl.readOnly = false;
          prcEl.focus();
          setHint('changed',
            `<i class="ti ti-refresh" style="vertical-align:-2px"></i>
             Produto parecido já cadastrado: <strong>${escapeHtml(produtoSalvo.nome)}</strong>.
             O código mudou de <strong>${escapeHtml(parecido.cod)}</strong> para <strong>${escapeHtml(cod)}</strong>.
             Confira o preço e altere se necessário.`
          );
          inputEl.dataset.tmpImagem  = imagem;
          inputEl.dataset.tmpOrigem  = `codigo alterado via ${encontrado.origem}`;
          inputEl.dataset.tmpMarca   = encontrado.marca || produtoSalvo.marca || '';
          inputEl.dataset.tmpCodigoAnterior = parecido.cod;
          inputEl.dataset.tmpCodigoAlterado = '1';
          imgEl.value = imagem;
          return;
        }

        nomEl.value    = encontrado.nome + (encontrado.marca ? ` — ${encontrado.marca}` : '');
        nomEl.readOnly = false; // deixa editar se quiser
        prcEl.readOnly = false;
        prcEl.focus();
        setHint('api',
          `<i class="ti ti-sparkles" style="vertical-align:-2px"></i>
           Produto encontrado via <strong>${encontrado.origem}</strong>: <strong>${escapeHtml(encontrado.nome)}</strong>
           ${encontrado.marca ? `<span style="opacity:.7">· ${escapeHtml(encontrado.marca)}</span>` : ''}
           — Confirme o preço e clique em Adicionar.`
        );
        // Guarda metadados temporários para usar ao adicionar
        inputEl.dataset.tmpImagem  = encontrado.imagem  || '';
        inputEl.dataset.tmpOrigem  = encontrado.origem  || '';
        inputEl.dataset.tmpMarca   = encontrado.marca   || '';
        inputEl.dataset.tmpCodigoAnterior = '';
        inputEl.dataset.tmpCodigoAlterado = '';
        imgEl.value = encontrado.imagem || '';
      } else {
        setHint('new',
          `<i class="ti ti-info-circle" style="vertical-align:-2px"></i>
           Código não encontrado nas bases. Preencha nome e preço para cadastrar manualmente.`
        );
        nomEl.readOnly = false;
        prcEl.readOnly = false;
        nomEl.focus();
        limparMetadadosTemporarios(inputEl);
        inputEl.dataset.tmpOrigem = 'manual';
        imgEl.value = '';
      }
    } finally {
      buscandoApi = false;
      setLoading(false);
    }

  } else if (cod.length < 8) {
    setHint('new',
      `<i class="ti ti-pencil" style="vertical-align:-2px"></i>
       Continue digitando ou preencha o nome e preço manualmente.`
    );
    nomEl.readOnly = false;
    prcEl.readOnly = false;
    limparMetadadosTemporarios(inputEl);
    imgEl.value = '';
  }
}

/* ==============================
   ADICIONAR AO CARRINHO
   ============================== */

function adicionarAoCarrinho() {
  const inputEl = document.getElementById('inp-cod');
  const cod     = inputEl.value.trim();
  const nome    = document.getElementById('inp-nom').value.trim();
  const preco   = parseFloat(document.getElementById('inp-prc').value);
  const qtd     = parseInt(document.getElementById('inp-qtd').value) || 1;
  const imagemDigitada = document.getElementById('inp-img').value.trim();

  if (!nome)  { document.getElementById('inp-nom').focus(); toast('⚠️ Informe o nome'); return; }
  if (!preco || preco <= 0) { document.getElementById('inp-prc').focus(); toast('⚠️ Informe o preço'); return; }
  if (!urlImagemValida(imagemDigitada)) {
    document.getElementById('inp-img').focus();
    toast('Informe uma URL de imagem com http ou https');
    return;
  }

  const imagem = imagemDigitada || inputEl.dataset.tmpImagem || '';
  const origem = inputEl.dataset.tmpOrigem || 'manual';
  const marca = inputEl.dataset.tmpMarca || '';
  const codAnterior = inputEl.dataset.tmpCodigoAnterior || '';
  const codigoAlterado = inputEl.dataset.tmpCodigoAlterado === '1' && codAnterior && banco[codAnterior];

  // Salva/atualiza banco se tiver código
  if (cod) {
    const isNovo = !banco[cod];
    banco[cod] = {
      ...banco[cod],
      nome,
      preco,
      imagem: imagem || banco[cod]?.imagem || '',
      origem,
      marca,
      codigoAnterior: codigoAlterado ? codAnterior : banco[cod]?.codigoAnterior || ''
    };

    if (codigoAlterado) {
      banco[codAnterior] = {
        ...banco[codAnterior],
        nome,
        preco,
        imagem: banco[codAnterior].imagem || imagem,
        marca: banco[codAnterior].marca || marca
      };
    }

    saveBanco();
    if (codigoAlterado && isNovo) toast(`Novo codigo vinculado a "${nome}"`);
    else if (isNovo) toast(`✅ "${nome}" salvo no banco!`);
  }

  // Adiciona ao carrinho (soma se já existe)
  const existente = cod ? carrinho.find(i => i.cod === cod) : null;
  if (existente) {
    existente.qtd += qtd;
    toast(`+${qtd} em "${nome}"`);
  } else {
    carrinho.push({ id: gerarId(), cod: cod || '—', nome, preco, qtd, imagem, origem });
    toast(`"${nome}" adicionado`);
  }

  limparScan();
  renderCarrinho();
}

function limparScan() {
  const inputEl = document.getElementById('inp-cod');
  inputEl.value = '';
  limparMetadadosTemporarios(inputEl);
  document.getElementById('inp-nom').value = '';
  document.getElementById('inp-prc').value = '';
  document.getElementById('inp-img').value = '';
  document.getElementById('inp-qtd').value = '1';
  document.getElementById('inp-nom').readOnly = false;
  document.getElementById('inp-prc').readOnly = false;
  setHint(null);
  inputEl.focus();
}

/* ==============================
   CARRINHO — AÇÕES
   ============================== */

function alterarQtd(id, delta) {
  const item = carrinho.find(i => i.id === id);
  if (!item) return;
  item.qtd = Math.max(1, item.qtd + delta);
  renderCarrinho();
}

function removerDoCarrinho(id) {
  const item = carrinho.find(i => i.id === id);
  carrinho = carrinho.filter(i => i.id !== id);
  if (item) toast(`"${item.nome}" removido`);
  renderCarrinho();
}

function limparCarrinho() {
  if (!carrinho.length) return;
  carrinho = [];
  toast('🗑️ Carrinho limpo');
  renderCarrinho();
}

/* ==============================
   IMPORTAR - RASCUNHOS
   ============================== */

function importarRascunhos() {
  const textoEl = document.getElementById('import-texto');
  const origemEl = document.getElementById('import-origem');
  const origemLote = origemEl.value.trim();
  const chaveNfce = extrairChaveNfce(origemLote) || extrairChaveNfce(textoEl.value);
  const texto = textoEl.value.trim();

  if (chaveNfce) origemEl.value = chaveNfce;

  if (!texto) {
    if (chaveNfce) {
      setImportStatus('warn',
        `Chave reconhecida: <strong>${escapeHtml(resumoChaveNfce(chaveNfce))}</strong>. ` +
        'Ela identifica a nota, mas este app ainda nao baixa os produtos sozinho sem o backend Firebase. Cole os itens abaixo para criar rascunhos.'
      );
      toast('Chave reconhecida. Falta colar os itens.');
    } else {
      setImportStatus('info', 'Cole os itens da nota, CSV ou planilha para criar rascunhos editaveis.');
      toast('Cole os itens da nota, CSV ou planilha');
    }
    textoEl.focus();
    return;
  }

  const novos = parseImportacao(texto, chaveNfce);
  if (!novos.length) {
    setImportStatus('warn', 'Nenhum item foi reconhecido. Use uma linha por produto, por exemplo: codigo; nome; preco; imagem.');
    toast('Nenhum item reconhecido para rascunho');
    return;
  }

  rascunhos = [...rascunhos, ...novos];
  saveRascunhos();
  if (chaveNfce) origemEl.value = chaveNfce;
  textoEl.value = '';
  renderRascunhos();
  setImportStatus(chaveNfce ? 'ok' : 'info',
    chaveNfce
      ? `${novos.length} rascunho${novos.length > 1 ? 's' : ''} criado${novos.length > 1 ? 's' : ''} e vinculado${novos.length > 1 ? 's' : ''} a NFC-e ${escapeHtml(resumoChaveNfce(chaveNfce))}.`
      : `${novos.length} rascunho${novos.length > 1 ? 's' : ''} criado${novos.length > 1 ? 's' : ''}.`
  );
  toast(`${novos.length} rascunho${novos.length > 1 ? 's' : ''} importado${novos.length > 1 ? 's' : ''}`);
}

async function importarPdfSelecionado() {
  const fileEl = document.getElementById('import-pdf');
  const textoEl = document.getElementById('import-texto');
  const origemEl = document.getElementById('import-origem');
  const file = fileEl?.files?.[0];

  if (!file) {
    setImportStatus('info', 'Escolha o PDF da nota para importar os rascunhos.');
    fileEl?.click();
    return;
  }

  if (file.type && file.type !== 'application/pdf') {
    setImportStatus('warn', 'Selecione um arquivo PDF.');
    fileEl.focus();
    return;
  }

  setLoading(true, 'Lendo PDF da nota...');
  setImportStatus('info', 'Lendo PDF e procurando itens da nota...');

  try {
    const texto = await extrairTextoPdf(file);
    if (!texto || texto.length < 20) {
      setImportStatus('warn', 'Nao encontrei texto no PDF. Se ele for imagem/scaneado, vai precisar de OCR no backend.');
      return;
    }

    textoEl.value = texto.slice(0, 20000);
    const chaveNfce = extrairChaveNfce(origemEl.value) || extrairChaveNfce(texto);
    if (chaveNfce) origemEl.value = chaveNfce;

    const novos = parseImportacao(texto, chaveNfce);
    if (!novos.length) {
      setImportStatus('warn', 'Texto extraido, mas nenhum item foi reconhecido. Ajuste o texto e clique em Importar rascunhos.');
      textoEl.focus();
      return;
    }

    rascunhos = [...rascunhos, ...novos];
    saveRascunhos();
    renderRascunhos();
    fileEl.value = '';
    atualizarNomePdf();
    setImportStatus('ok',
      `${novos.length} rascunho${novos.length > 1 ? 's' : ''} criado${novos.length > 1 ? 's' : ''} a partir do PDF.` +
      (chaveNfce ? ` NFC-e ${escapeHtml(resumoChaveNfce(chaveNfce))}.` : '')
    );
    toast(`${novos.length} rascunho${novos.length > 1 ? 's' : ''} importado${novos.length > 1 ? 's' : ''} do PDF`);
  } catch (err) {
    console.error('Erro ao ler PDF:', err);
    setImportStatus('warn', err.message || 'Nao foi possivel ler o PDF.');
    toast('Nao foi possivel ler o PDF');
  } finally {
    setLoading(false);
  }
}

function atualizarNomePdf() {
  const fileEl = document.getElementById('import-pdf');
  const nameEl = document.getElementById('import-pdf-name');
  if (!nameEl) return;
  const file = fileEl?.files?.[0];
  nameEl.textContent = file ? file.name : 'Nenhum PDF selecionado';
}

function onPdfSelecionado() {
  atualizarNomePdf();
  const fileEl = document.getElementById('import-pdf');
  if (fileEl?.files?.[0]) importarPdfSelecionado();
}

function preencherFormularioEtiqueta(resultado, match) {
  const codEl = document.getElementById('inp-cod');
  const nomEl = document.getElementById('inp-nom');
  const prcEl = document.getElementById('inp-prc');
  const qtdEl = document.getElementById('inp-qtd');
  const imgEl = document.getElementById('inp-img');

  limparMetadadosTemporarios(codEl);
  codEl.value = match?.cod || '';
  nomEl.value = match?.produto?.nome || resultado.nome;
  prcEl.value = resultado.preco.toFixed(2);
  qtdEl.value = '1';
  imgEl.value = match?.produto?.imagem || '';
  nomEl.readOnly = false;
  prcEl.readOnly = false;

  codEl.dataset.tmpOrigem = match ? 'foto etiqueta + banco' : 'foto etiqueta';
  codEl.dataset.tmpImagem = match?.produto?.imagem || '';
  codEl.dataset.tmpMarca = match?.produto?.marca || '';
}

function aplicarEtiquetaNoCarrinho(resultado, confianca = 0) {
  const match = encontrarProdutoBancoPorNome(resultado.nome);
  preencherFormularioEtiqueta(resultado, match);

  const nomeReconhecido = resultado.nome && resultado.nome !== 'Produto da etiqueta';
  const confiancaOk = !confianca || confianca >= 30;
  const nomeFinal = match?.produto?.nome || resultado.nome;

  if (!nomeReconhecido || !confiancaOk) {
    setHint('lookup',
      `<i class="ti ti-tag" style="vertical-align:-2px"></i>
       Etiqueta lida: <strong>${escapeHtml(nomeFinal)}</strong> por <strong>${fmtBRL(resultado.preco)}</strong>.
       Confira os campos e clique em Adicionar.`
    );
    toast('Confira a etiqueta antes de adicionar');
    document.getElementById(nomeReconhecido ? 'inp-prc' : 'inp-nom')?.focus();
    return;
  }

  adicionarAoCarrinho();
  setHint('found',
    `<i class="ti ti-circle-check" style="vertical-align:-2px"></i>
     Etiqueta lida: <strong>${escapeHtml(nomeFinal)}</strong> por <strong>${fmtBRL(resultado.preco)}</strong>.
     ${match ? 'Produto ligado ao banco e imagem reaproveitada.' : 'Produto adicionado sem codigo de barras.'}`
  );
}

async function onFotoPrecoSelecionada() {
  const fileEl = document.getElementById('price-photo');
  const file = fileEl?.files?.[0];
  if (!file) return;

  if (file.type && !file.type.startsWith('image/')) {
    toast('Escolha uma foto da etiqueta ou cartaz');
    fileEl.value = '';
    return;
  }

  const ocr = window.Tesseract || globalThis.Tesseract;
  if (!ocr || typeof ocr.recognize !== 'function') {
    setHint('lookup',
      `<i class="ti ti-alert-circle" style="vertical-align:-2px"></i>
       O leitor de etiqueta nao carregou. Verifique a internet, recarregue a pagina e tente novamente.`
    );
    toast('Leitor de etiqueta nao carregou');
    fileEl.value = '';
    return;
  }

  setLoading(true, 'Lendo etiqueta de preco...');

  try {
    const leitura = await ocr.recognize(file, 'por+eng', {
      logger(info) {
        if (!info?.status) return;
        const msgEl = document.getElementById('loading-msg');
        if (!msgEl) return;
        if (info.status === 'recognizing text') {
          const progresso = Math.round((info.progress || 0) * 100);
          msgEl.textContent = `Lendo etiqueta... ${progresso}%`;
        } else if (info.status.includes('loading')) {
          msgEl.textContent = 'Carregando leitor da etiqueta...';
        }
      }
    });

    const texto = leitura?.data?.text || '';
    const resultado = parseEtiquetaPreco(texto);
    if (!resultado) {
      setHint('lookup',
        `<i class="ti ti-alert-circle" style="vertical-align:-2px"></i>
         Nao encontrei um preco claro na foto. Tente aproximar, melhorar a luz ou preencher manualmente.`
      );
      toast('Preco nao reconhecido na etiqueta');
      return;
    }

    aplicarEtiquetaNoCarrinho(resultado, leitura?.data?.confidence || 0);
  } catch (err) {
    console.error('Erro ao ler etiqueta:', err);
    setHint('lookup',
      `<i class="ti ti-alert-circle" style="vertical-align:-2px"></i>
       Nao foi possivel ler a etiqueta. Tente outra foto ou preencha manualmente.`
    );
    toast('Nao foi possivel ler a etiqueta');
  } finally {
    setLoading(false);
    fileEl.value = '';
  }
}

function getRascunhoInput(id, campo) {
  return document.getElementById(`ras-${campo}-${id}`);
}

function lerRascunhoDaTela(id) {
  return {
    cod: getRascunhoInput(id, 'cod')?.value.trim() || '',
    nome: getRascunhoInput(id, 'nom')?.value.trim() || '',
    preco: parseFloat(getRascunhoInput(id, 'prc')?.value || '0') || 0,
    imagem: getRascunhoInput(id, 'img')?.value.trim() || ''
  };
}

function salvarRascunho(id) {
  const draft = rascunhos.find((item) => item.id === id);
  if (!draft) return;

  const editado = lerRascunhoDaTela(id);
  if (!editado.cod) { getRascunhoInput(id, 'cod')?.focus(); toast('Informe o codigo de barras'); return; }
  if (!editado.nome) { getRascunhoInput(id, 'nom')?.focus(); toast('Informe o nome'); return; }
  if (!editado.preco || editado.preco <= 0) { getRascunhoInput(id, 'prc')?.focus(); toast('Informe o preço da sua loja'); return; }
  if (!urlImagemValida(editado.imagem)) { getRascunhoInput(id, 'img')?.focus(); toast('Informe uma URL de imagem com http ou https'); return; }

  banco[editado.cod] = {
    ...banco[editado.cod],
    nome: editado.nome,
    preco: editado.preco,
    imagem: editado.imagem || banco[editado.cod]?.imagem || draft.imagem || '',
    origem: draft.origem || 'importacao',
    nfce: draft.nfce || banco[editado.cod]?.nfce || ''
  };

  rascunhos = rascunhos.filter((item) => item.id !== id);
  saveBanco();
  saveRascunhos();
  deleteRascunhoFirestore(id);
  renderRascunhos();
  renderBanco();
  toast(`"${editado.nome}" salvo no banco`);
}

function descartarRascunho(id) {
  rascunhos = rascunhos.filter((item) => item.id !== id);
  saveRascunhos();
  deleteRascunhoFirestore(id);
  renderRascunhos();
}

function limparRascunhos() {
  if (!rascunhos.length) return;
  if (!confirm('Limpar todos os rascunhos importados?')) return;
  const ids = rascunhos.map((item) => item.id).filter(Boolean);
  rascunhos = [];
  saveRascunhos();
  deleteRascunhosFirestore(ids);
  renderRascunhos();
  toast('Rascunhos limpos');
}

function renderRascunhos() {
  const lista = document.getElementById('rascunho-lista');
  const empty = document.getElementById('empty-rascunhos');
  const count = document.getElementById('rascunho-count');
  const btnLimpar = document.getElementById('btn-limpar-rascunhos');
  if (!lista || !empty || !count || !btnLimpar) return;

  count.textContent = `${rascunhos.length} rascunho${rascunhos.length !== 1 ? 's' : ''}`;
  empty.style.display = rascunhos.length ? 'none' : 'block';
  btnLimpar.style.display = rascunhos.length ? 'flex' : 'none';
  lista.innerHTML = '';

  rascunhos.forEach((item, idx) => {
    const el = document.createElement('div');
    el.className = 'rascunho-card';
    el.setAttribute('role', 'listitem');
    const ordem = item.ordem || idx + 1;
    el.innerHTML = `
      ${thumbHtml(item.imagem || '', 'bc-thumb')}
      <div class="rascunho-fields">
        <div class="ras-meta">
          Item ${String(ordem).padStart(2, '0')}
          ${item.nfce ? `<span>NFC-e ${escapeHtml(resumoChaveNfce(item.nfce))}</span>` : ''}
        </div>
        <input class="ras-cod" type="text" id="ras-cod-${item.id}" value="${escapeHtml(item.cod || '')}" placeholder="Código de barras" inputmode="numeric" />
        <input class="ras-nom" type="text" id="ras-nom-${item.id}" value="${escapeHtml(item.nome || '')}" placeholder="Nome do produto" />
        <input class="ras-prc" type="number" id="ras-prc-${item.id}" value="${item.preco || ''}" placeholder="Preço da loja" step="0.01" min="0" />
        <input class="ras-img" type="url" id="ras-img-${item.id}" value="${escapeHtml(item.imagem || '')}" placeholder="URL da imagem" />
      </div>
      <div class="rascunho-actions">
        <button class="btn-sm" onclick="salvarRascunho('${escapeCod(item.id)}')">
          <i class="ti ti-check"></i> Salvar
        </button>
        <button class="btn-sm danger" onclick="descartarRascunho('${escapeCod(item.id)}')" aria-label="Descartar">
          <i class="ti ti-x"></i>
        </button>
      </div>
    `;
    lista.appendChild(el);
  });
}

/* ==============================
   RENDERIZAR CARRINHO
   ============================== */

function thumbHtml(imagem, classes) {
  if (imagem) {
    return `<div class="${classes}"><img src="${escapeHtml(imagem)}" alt="" loading="lazy" onerror="this.parentElement.innerHTML='<i class=\\'ti ti-package\\'></i>'"/></div>`;
  }
  return `<div class="${classes}"><i class="ti ti-package" aria-hidden="true"></i></div>`;
}

function renderCarrinho() {
  const lista     = document.getElementById('lista-carrinho');
  const empty     = document.getElementById('empty-carrinho');
  const rodape    = document.getElementById('rodape');
  const btnLimpar = document.getElementById('btn-limpar');

  const total = carrinho.reduce((s, i) => s + i.preco * i.qtd, 0);
  const unid  = carrinho.reduce((s, i) => s + i.qtd, 0);
  const qtdIt = carrinho.length;

  document.getElementById('st-itens').textContent  = qtdIt;
  document.getElementById('st-unid').textContent   = unid;
  document.getElementById('st-total').textContent  = fmtBRL(total);
  document.getElementById('rodape-total').textContent = fmtBRL(total);
  document.getElementById('lbl-carrinho').textContent =
    qtdIt > 0 ? `${qtdIt} produto${qtdIt > 1 ? 's' : ''} no carrinho` : 'Carrinho vazio';

  empty.style.display  = qtdIt === 0 ? 'block' : 'none';
  rodape.style.display = qtdIt === 0 ? 'none'  : 'flex';
  btnLimpar.style.display = qtdIt === 0 ? 'none' : 'flex';

  lista.innerHTML = '';
  carrinho.forEach((item, idx) => {
    const sub = item.preco * item.qtd;
    const el  = document.createElement('div');
    el.className = 'item-card';
    el.setAttribute('role', 'listitem');
    el.innerHTML = `
      <span class="item-num">${String(idx + 1).padStart(2, '0')}</span>
      ${thumbHtml(item.imagem, 'item-thumb')}
      <div class="item-info">
        <div class="item-nome">${escapeHtml(item.nome)}</div>
        <div class="item-cod"><i class="ti ti-barcode" style="font-size:11px;vertical-align:-1px"></i> ${escapeHtml(item.cod)}</div>
        ${item.origem && item.origem !== 'manual' ? `<div class="item-origem">via ${escapeHtml(item.origem)}</div>` : ''}
      </div>
      <div class="qty-ctrl">
        <button class="btn-qty" onclick="alterarQtd('${item.id}',-1)" aria-label="Diminuir">−</button>
        <span class="qty-num">${item.qtd}</span>
        <button class="btn-qty" onclick="alterarQtd('${item.id}',1)" aria-label="Aumentar">+</button>
      </div>
      <div class="item-preco">
        <div class="item-subtotal">${fmtBRL(sub)}</div>
        <div class="item-unit">${fmtBRL(item.preco)}/un</div>
      </div>
      <button class="btn-del" onclick="removerDoCarrinho('${item.id}')" aria-label="Remover ${escapeHtml(item.nome)}">
        <i class="ti ti-trash"></i>
      </button>
    `;
    lista.appendChild(el);
  });
}

/* ==============================
   BANCO — RENDERIZAR
   ============================== */

function renderBanco() {
  const busca = document.getElementById('busca-banco').value.toLowerCase().trim();
  const lista = document.getElementById('banco-lista');
  const empty = document.getElementById('empty-banco');
  const count = document.getElementById('banco-count');

  const chaves = Object.keys(banco).filter(cod =>
    !busca || cod.includes(busca) || banco[cod].nome.toLowerCase().includes(busca)
  ).sort((a, b) => banco[a].nome.localeCompare(banco[b].nome));

  count.textContent = `${chaves.length} produto${chaves.length !== 1 ? 's' : ''}`;
  empty.style.display = chaves.length === 0 ? 'block' : 'none';
  lista.innerHTML = '';

  chaves.forEach(cod => {
    const p   = banco[cod];
    const div = document.createElement('div');
    div.className = 'banco-card';
    div.id = 'bc-' + cod;
    div.setAttribute('role', 'listitem');
    div.innerHTML = `
      <div class="banco-card-row">
        ${thumbHtml(p.imagem || '', 'bc-thumb')}
        <div class="bc-info">
          <div class="bc-nome">${escapeHtml(p.nome)}</div>
          <div class="bc-cod"><i class="ti ti-barcode" style="font-size:11px;vertical-align:-1px"></i> ${escapeHtml(cod)}</div>
          ${p.codigoAnterior ? `<div class="bc-origem">codigo anterior: ${escapeHtml(p.codigoAnterior)}</div>` : ''}
          ${p.nfce ? `<div class="bc-origem">NFC-e ${escapeHtml(resumoChaveNfce(p.nfce))}</div>` : ''}
          ${p.origem && p.origem !== 'manual' ? `<div class="bc-origem">via ${escapeHtml(p.origem)}</div>` : ''}
        </div>
        <span class="bc-preco">${fmtBRL(p.preco)}</span>
        <button class="btn-sm" onclick="editarBanco('${escapeCod(cod)}')">
          <i class="ti ti-edit"></i> Editar
        </button>
        <button class="btn-sm danger" onclick="deletarBanco('${escapeCod(cod)}')" aria-label="Deletar">
          <i class="ti ti-trash"></i>
        </button>
      </div>
    `;
    lista.appendChild(div);
  });
}

/* ==============================
   BANCO — EDITAR / DELETAR
   ============================== */

function editarBanco(cod) {
  const p    = banco[cod];
  const card = document.getElementById('bc-' + cod);
  if (!p || !card || card.querySelector('.inline-edit')) return;

  const row = document.createElement('div');
  row.className = 'inline-edit';
  row.innerHTML = `
    <input class="ie-nom" type="text" value="${escapeHtml(p.nome)}" id="ie-nom-${escapeCod(cod)}" placeholder="Nome" />
    <input class="ie-prc" type="number" step="0.01" min="0" value="${p.preco}" id="ie-prc-${escapeCod(cod)}" placeholder="Preço" />
    <input class="ie-img" type="url" value="${escapeHtml(p.imagem || '')}" id="ie-img-${escapeCod(cod)}" placeholder="URL da imagem" />
    <button class="btn-sm" onclick="salvarEdicaoBanco('${escapeCod(cod)}')">
      <i class="ti ti-check"></i> Salvar
    </button>
    <button class="btn-sm" onclick="renderBanco()">Cancelar</button>
  `;
  card.appendChild(row);
  document.getElementById('ie-nom-' + cod)?.focus();
}

function salvarEdicaoBanco(cod) {
  const nomEl = document.getElementById('ie-nom-' + cod);
  const prcEl = document.getElementById('ie-prc-' + cod);
  const imgEl = document.getElementById('ie-img-' + cod);
  if (!nomEl || !prcEl || !imgEl) return;

  const nome  = nomEl.value.trim();
  const preco = parseFloat(prcEl.value);
  const imagem = imgEl.value.trim();
  if (!nome)        { nomEl.focus(); toast('⚠️ Informe o nome'); return; }
  if (!preco || preco <= 0) { prcEl.focus(); toast('⚠️ Informe o preço'); return; }
  if (!urlImagemValida(imagem)) { imgEl.focus(); toast('Informe uma URL de imagem com http ou https'); return; }

  banco[cod] = { ...banco[cod], nome, preco, imagem };
  saveBanco();
  toast(`✅ "${nome}" atualizado`);
  renderBanco();
}

function deletarBanco(cod) {
  const p = banco[cod];
  if (!p) return;
  if (!confirm(`Remover "${p.nome}" do banco?`)) return;
  delete banco[cod];
  saveBanco();
  deleteProdutoFirestore(cod);
  toast(`"${p.nome}" removido do banco`);
  renderBanco();
}

/* ==============================
   EVENTOS DE TECLADO
   ============================== */

function bindKeyboard() {
  const cod = document.getElementById('inp-cod');
  const nom = document.getElementById('inp-nom');
  const prc = document.getElementById('inp-prc');
  const img = document.getElementById('inp-img');
  const qtd = document.getElementById('inp-qtd');

  // Input do código: dispara busca após pausa de 600ms
  let _debounce;
  cod.addEventListener('input', () => {
    clearTimeout(_debounce);
    setHint(null);
    _debounce = setTimeout(() => onCodigoInput(), 600);
  });

  cod.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      clearTimeout(_debounce);
      onCodigoInput().then(() => {
        if (!nom.readOnly) nom.focus();
        else adicionarAoCarrinho();
      });
    }
  });

  nom.addEventListener('keydown', e => { if (e.key === 'Enter') prc.focus(); });
  prc.addEventListener('keydown', e => { if (e.key === 'Enter') qtd.focus(); });
  img.addEventListener('keydown', e => { if (e.key === 'Enter') adicionarAoCarrinho(); });
  qtd.addEventListener('keydown', e => { if (e.key === 'Enter') adicionarAoCarrinho(); });
}

/* ==============================
   INIT
   ============================== */

document.addEventListener('DOMContentLoaded', () => {
  loadBanco();
  loadRascunhos();
  bindKeyboard();
  renderCarrinho();
  renderRascunhos();
  initFirestoreSync();
  document.getElementById('inp-cod').focus();
});
