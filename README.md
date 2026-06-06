# 🛒 Carrinho de Compras

App web para leitura de códigos de barras, registro de produtos e controle de gastos no mercado.

## Funcionalidades

- **Leitura de código de barras** — escaneie ou digite o código do produto
- **Banco de produtos** — produtos são salvos automaticamente ao primeiro cadastro
- **Reconhecimento automático** — ao redigitar um código já cadastrado, nome e preço preenchem sozinhos
- **Carrinho em tempo real** — total atualizado conforme você adiciona itens
- **Editar/remover** — ajuste quantidades ou remova produtos do carrinho
- **Gerenciar banco** — edite ou exclua produtos cadastrados

## Estrutura de arquivos

```
carrinho-mercado/
├── index.html   # Estrutura da página
├── style.css    # Estilos e layout
├── app.js       # Lógica da aplicação
└── README.md
```

## Como usar localmente

Para usar a câmera, rode o app em `localhost`:

```bash
python -m http.server 5173
```

Depois abra `http://localhost:5173`.

Abrir o `index.html` direto no navegador pode bloquear a câmera por restrição de segurança.

---

## Deploy no GitHub Pages

1. Crie um repositório no GitHub (ex: `carrinho-mercado`)
2. Faça upload dos arquivos ou use Git:

```bash
git init
git add .
git commit -m "primeiro commit"
git branch -M main
git remote add origin https://github.com/SEU_USUARIO/carrinho-mercado.git
git push -u origin main
```

3. No repositório, vá em **Settings → Pages**
4. Em **Source**, selecione `Deploy from a branch` → `main` → `/ (root)`
5. Clique em **Save**
6. Em alguns minutos seu app estará em: `https://SEU_USUARIO.github.io/carrinho-mercado`

---

## Deploy no Firebase Hosting

### Pré-requisitos

```bash
npx -y firebase-tools@latest login
```

### Inicializar projeto

```bash
npx -y firebase-tools@latest init hosting
```

Quando perguntado:
- **Public directory:** `.` (ponto — raiz do projeto)
- **Configure as single-page app:** `No`
- **Overwrite index.html:** `No`

Isso cria o arquivo `firebase.json`.

### Fazer o deploy

```bash
npx -y firebase-tools@latest deploy --only hosting --project mercado-facil-2026
```

Seu app ficará disponível em: `https://SEU_PROJETO.web.app`

### firebase.json gerado automaticamente

Se preferir criar manualmente:

```json
{
  "hosting": {
    "public": ".",
    "ignore": [
      "firebase.json",
      ".firebaserc",
      "**/.*",
      "**/node_modules/**",
      "README.md"
    ]
  }
}
```

---

## Dados

Os produtos do banco são salvos no `localStorage` do navegador com a chave `mercado_banco_v1`. Os dados persistem entre sessões no mesmo dispositivo/navegador.

Para sincronizar entre dispositivos, o próximo passo seria integrar com Firebase Firestore.
