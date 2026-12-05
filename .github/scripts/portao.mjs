#!/usr/bin/env node
// O portão do prumo (a check run prumo/portao), da S2a: o docs/designs/servidor-construcao.md do
// guedesdiogo/prumo, seção 2, com a prova do aperto do docs/designs/catraca.md, seção 13. Copie para
// .github/scripts/portao.mjs, com o regua.mjs em .github/scripts/regua.mjs, o
// .github/workflows/portao.yml e o .prumo/qualidade/portao.json. Roda no Node 22 ou mais novo, só
// com os módulos do Node e o fetch global. Lê tudo pela API, com o token do app da CI, e não executa
// nada do head de um PR. O catraca.mjs em .github/scripts/ é opcional e liga a trava do código
// movido no glob (o docs/designs/verificacao.md, seção 10). O freio.mjs em .github/scripts/ também é
// opcional e liga o freio automático (o docs/designs/freio.md, S9); o freio do lab lê os registros
// pelo verificador.mjs da S6, que o freio.mjs carrega quando ele está na pasta.
//
//   node .github/scripts/portao.mjs avaliar    publica o prumo/portao no head de cada PR aberto para
//                                              a branch padrão e escreve os outputs candidatos e
//                                              freio_lab (o estado do smoke do lab)
//   node .github/scripts/portao.mjs atualizar  atualiza com a branch padrão o primeiro dos
//                                              CANDIDATOS que o GitHub aceitar
//
// O env: GH_TOKEN, GITHUB_REPOSITORY e GITHUB_SHA (a ponta da main do checkout); no avaliar, também
// o PRUMO_CI_APP (o app-slug do token), a PRUMO_DONOS, a PRUMO_AUTOMERGE, a PRUMO_APERTO e a
// PRUMO_FREIO; no atualizar, o CANDIDATOS. A saída é 0 quando publicou, também o em andamento e o
// vermelho, e 1 só num erro do próprio script. Uma falha da API vira a trava api.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { compararRegua, globRegex, globValido } from './regua.mjs'

export { globRegex, globValido } from './regua.mjs'

export const NOME = 'prumo/portao'
// O app GitHub Actions: o «CI passed», o «Revisão IA» e o prumo/verificador que contam vêm dele.
export const ACTIONS = 15368
const AUTO_FIX = new Set(['CI passed', 'Revisão IA', 'prumo/verificador'])
const VERMELHAS_DO_TETO = new Set(['failure', 'timed_out'])
const VERMELHAS_NO_HEAD = new Set(['failure', 'timed_out', 'action_required', 'startup_failure'])
const COTA_MINIMA = 200
// A API lista até 3.000 arquivos e 250 commits por PR. No teto, ela não diz se há mais, e o portão
// trata o teto como grande-demais.
const TETO_ARQUIVOS = 3000
const TETO_COMMITS = 250
const MAX_LINHAS = 50
const MINUTO = 60e3
const HORA = 60 * MINUTO
const SETE_DIAS = 7 * 24 * HORA
// O run da conformidade mais velho que isto não freia (D-S9-19).
const IDADE_CONFORMIDADE = 8 * 24 * HORA
const ORDEM = 'ordem-do-owner'
const REVERT = 'revert'
const MERGE_MANUAL = 'merge:manual'
const DEPENDABOT = 'dependabot[bot]'
const ENDURECEM = new Set([MERGE_MANUAL, 'critico', 'seguranca'])
const QUALIDADE = '.prumo/qualidade'
const ESPERA = 'espera o owner'

// Os caminhos protegidos do padrão (seção 2.4). O portao.json do projeto soma os dele.
export const PROTEGIDOS = [
  '.github/**', '.claude/**', '**/CLAUDE.md', '**/REVIEW.md', 'CODEOWNERS', 'docs/CODEOWNERS', 'prumo/**',
  '**/.gitleaksignore', '**/.gitleaks.toml', '**/.semgrepignore', '**/osv-scanner.toml',
  '.prumo/qualidade/**', '**/verify-*/**',
]
// Os manifestos e os lockfiles: a regex deps do exemplos/github/workflows/ci.yml, copiada como está.
export const DEPS = /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|deno\.lock|[^/]*requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|pdm\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|osv-scanner\.toml)$/
// Os dois que trocam o registro dos pacotes.
const REGISTRO = /(^|\/)(\.npmrc|bunfig\.toml)$/
// A job «CI passed» no ci.yml da main: uma linha name: com indentação, com ou sem aspas e com um
// comentário no fim.
export const SEM_CI = /^[ \t]+name:[ \t]*(["']?)CI passed\1[ \t]*(#.*)?\r?$/m

// As expressões do git-guard, cópias da hasVerification e da hasCloses do
// mods/git-guard/hooks/parse.ts do prumo: o projeto copia este arquivo sem os mods. O
// portao.test.mjs do prumo confere que as duas versões concordam.
export const hasVerification = (text) =>
  /^[ \t]{0,3}(#{1,6}[ \t].*(verifica[çc][ãa]o|verification)|(\*\*|__).*(verifica[çc][ãa]o|verification).*(\*\*|__))/im.test(text)
export const hasCloses = (text) =>
  /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)[ \t]*:?[ \t]+([\w.-]+\/[\w.-]+)?#\d+\b/i.test(text)

// O arquivo dos globs do mapa do verify-<app> (o docs/designs/verificacao.md do prumo, seção 10): a
// trava do código movido no glob o tira dos protegidos quando o PR só acrescenta, no fim da lista de
// uma página, o arquivo novo com o código tirado dos arquivos dela.
export const GLOBS_DO_MAPA = '**/verify-*/features/globs.json'
const GLOBS_DO_MAPA_RE = globRegex(GLOBS_DO_MAPA)
const MIN_MOVIDAS = 10
const MIN_CARACTERES = 10
// O PR que toca estes caminhos nunca passa como o PR que o freio do lab deixa passar: o run do
// pull_request roda o workflow e os roteiros do próprio PR (D-S9-23).
const FORA_DO_LAB = ['.github/**', '**/verify-*/**'].map(globRegex)

// As linhas do patch de um arquivo da API, pelos hunks: as acrescentadas, com a linha no head, e as
// removidas, com a linha na base. O patch traz as linhas de contexto, que andam nos dois lados. O
// freio.mjs a recebe como argumento, para conferir o revert (docs/designs/freio.md, seção 4).
export function linhasDoPatch(patch) {
  const acrescentadas = []
  const removidas = []
  const linhas = patch.split('\n')
  let i = 0
  while (i < linhas.length) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(linhas[i++])
    if (!h) continue
    let nb = Number(h[1])
    let cb = h[2] === undefined ? 1 : Number(h[2])
    let nh = Number(h[3])
    let ch = h[4] === undefined ? 1 : Number(h[4])
    while ((cb > 0 || ch > 0) && i < linhas.length) {
      const x = linhas[i++]
      if (x.startsWith('-')) {
        removidas.push({ linha: nb++, texto: x.slice(1) })
        cb--
      } else if (x.startsWith('+')) {
        acrescentadas.push({ linha: nh++, texto: x.slice(1) })
        ch--
      } else if (!x.startsWith('\\')) {
        nb++
        nh++
        cb--
        ch--
      }
    }
  }
  return { acrescentadas, removidas }
}

// A linha não trivial (seção 10, item 4): não vazia, com pelo menos 10 caracteres depois da
// normalização, nem só pontuação, nem só um import ou um export … from. O import e o export saem do
// texto cru, porque a normalizar tira o export do começo.
function naoTrivial(texto, trecho) {
  const cru = texto.trim()
  // O import estático (não o import() nem o import.meta), e o export … from ou o fim de um import de
  // várias linhas (} from '…'), que acabam no caminho do módulo.
  if (/^import\b(?!\s*[(.])/.test(cru) || /^(?:export\b|\})[^'"]*\bfrom\s*['"][^'"]*['"]\s*;?$/.test(cru)) return false
  return trecho.length >= MIN_CARACTERES && !/^[\p{P}\p{S}\s]*$/u.test(trecho)
}

// O globs.json lido como dados: um objeto com as paginas, cada uma uma lista de textos. Fora disso,
// null.
function lerGlobs(texto) {
  let g
  try {
    g = JSON.parse(texto)
  } catch {
    return null
  }
  const objeto = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
  if (!objeto(g) || !objeto(g.paginas)) return null
  if (!Object.values(g.paginas).every((l) => Array.isArray(l) && l.every((x) => typeof x === 'string'))) return null
  return g
}

// O código movido no glob (seção 10): libera o arquivo dos globs quando o head só acrescenta, no fim
// da lista de cada página, o caminho literal de um arquivo que o PR cria, e pelo menos metade das
// linhas não triviais dele, e pelo menos 10, vêm de linhas tiradas no PR dos arquivos da mesma página
// na merge-base. Os globsBase e globsHead são os textos dos dois globs.json, os arquivos são os do
// GET /pulls/{n}/files, com o patch, e a catraca é o módulo do catraca.mjs (a casarMovidas, a
// normalizar e a linguagem). Devolve { libera: true, linhas } com uma linha glob-movido por arquivo
// novo, ou { libera: false, motivo } com o primeiro item que falhou.
export function globMovido({ globsBase, globsHead, arquivos, catraca }) {
  const nao = (motivo) => ({ libera: false, motivo })
  const base = lerGlobs(globsBase)
  const head = lerGlobs(globsHead)
  if (!base) return nao('o globs.json da merge-base não é um objeto com as paginas')
  if (!head) return nao('o globs.json do head não é um objeto com as paginas')
  const paginas = Object.keys(base.paginas).sort()
  if (paginas.join('\0') !== Object.keys(head.paginas).sort().join('\0')) return nao('as páginas do head não são as da merge-base')
  // Fora das entradas acrescentadas, o head é a merge-base: as outras chaves também.
  const resto = (g) => JSON.stringify(Object.keys(g).filter((k) => k !== 'paginas').sort().map((k) => [k, g[k]]))
  if (resto(base) !== resto(head)) return nao('o globs.json muda fora das paginas')
  const novos = new Map()
  for (const p of paginas) {
    const antes = base.paginas[p]
    const depois = head.paginas[p]
    if (depois.length < antes.length || antes.some((g, i) => depois[i] !== g)) return nao(`a lista da página ${p} não começa com a da merge-base`)
    if (depois.length > antes.length) novos.set(p, depois.slice(antes.length))
  }
  if (!novos.size) return nao('nenhuma entrada acrescentada no fim de uma página')
  const porNome = new Map(arquivos.map((f) => [f.filename, f]))
  // As entradas acrescentadas, de todas as páginas, antes de qualquer regex do head: o curinga
  // acrescentado nunca vira regex, porque a de muitos ** contra um caminho longo trava o portão.
  for (const [p, entradas] of novos) {
    for (const e of entradas) {
      if (/[*?]/.test(e)) return nao(`a entrada ${e} da página ${p} tem curinga`)
      if (entradas.indexOf(e) !== entradas.lastIndexOf(e)) return nao(`a entrada ${e} da página ${p} se repete`)
      if (porNome.get(e)?.status !== 'added') return nao(`a entrada ${e} da página ${p} não é um arquivo que o PR cria`)
    }
  }
  // Os globs de cada página no head, que são os da merge-base e as entradas literais: a entrada que
  // casa também com outra página deixa o mapa inválido (seção 4 do plano, regra 4).
  const doHead = new Map(paginas.map((q) => [q, head.paginas[q].map(globRegex)]))
  for (const [p, entradas] of novos) {
    for (const e of entradas) {
      const outra = paginas.find((q) => q !== p && doHead.get(q).some((re) => re.test(e)))
      if (outra) return nao(`a entrada ${e} da página ${p} casa também com a página ${outra}`)
    }
  }
  const { casarMovidas, normalizar, linguagem } = catraca
  const contam = (lista, arquivo) => lista.flatMap(({ linha, texto }) => {
    const trecho = normalizar(texto, linguagem(arquivo))
    return naoTrivial(texto, trecho) ? [{ metrica: 'linha', trecho, arquivo, linha }] : []
  })
  // O renomeado sem mudança vem sem patch na API e não tira nem acrescenta linha. Fora ele, sem o patch
  // de um arquivo do PR não dá para conferir para onde o código foi.
  const patchDe = (f) => (f.status === 'renamed' && f.changes === 0 ? '' : f.patch)
  const semPatchFora = arquivos.find((f) => f.status !== 'removed' && typeof patchDe(f) !== 'string')
  if (semPatchFora) return nao(`o patch de ${semPatchFora.filename} não veio na resposta da API`)
  const linhas = []
  for (const [p, entradas] of novos) {
    // Os arquivos da página pelo nome na merge-base: o anterior do renomeado.
    const res = base.paginas[p].map(globRegex)
    const daPagina = arquivos.filter((f) => f.status !== 'added' && res.some((re) => re.test(f.status === 'renamed' ? f.previous_filename : f.filename)))
    const semPatch = daPagina.find((f) => typeof patchDe(f) !== 'string')
    if (semPatch) return nao(`o patch de ${semPatch.filename} não veio na resposta da API`)
    const acrescentadas = entradas.flatMap((e) => contam(linhasDoPatch(porNome.get(e).patch).acrescentadas, e))
    const removidas = daPagina.flatMap((f) => contam(linhasDoPatch(patchDe(f)).removidas, f.status === 'renamed' ? f.previous_filename : f.filename))
    // A linha tirada que o PR devolve a um arquivo dele, fora as entradas desta página, não saiu para
    // elas: a reindentada ou mudada de lugar no mesmo arquivo, e a que vai para outro arquivo novo,
    // também a entrada de outra página. O código copiado para a entrada não conta como movido.
    const devolvidas = arquivos.filter((f) => f.status !== 'removed' && !entradas.includes(f.filename)).flatMap((f) => contam(linhasDoPatch(patchDe(f)).acrescentadas, f.filename))
    const tiradas = casarMovidas(removidas, devolvidas).novas
    // Uma casarMovidas por página: cada linha tirada paga uma acrescentada só, entre todos os arquivos
    // novos da página.
    const { movidas } = casarMovidas(acrescentadas, tiradas)
    for (const e of entradas) {
      const m = acrescentadas.filter((a) => a.arquivo === e).length
      const n = movidas.filter((a) => a.arquivo === e).length
      if (n < MIN_MOVIDAS || 2 * n < m) return nao(`${e} → ${p}: ${n} de ${m} linhas não triviais movidas, e o mínimo é a metade e ${MIN_MOVIDAS}`)
      linhas.push(`glob-movido · ${e} → ${p} · ${n} de ${m} linhas movidas`)
    }
  }
  return { libera: true, linhas }
}

// O portao.json: as chaves kanban (booleano) e protegidos (uma lista de globs), e nenhuma outra.
export function lerConfig(texto) {
  const invalida = (motivo) => ({ ok: false, motivo, kanban: false, protegidos: [] })
  if (texto == null) return invalida('o arquivo falta')
  let c
  try {
    c = JSON.parse(texto)
  } catch {
    return invalida('não é JSON')
  }
  if (!c || typeof c !== 'object' || Array.isArray(c)) return invalida('não é um objeto')
  if (Object.keys(c).sort().join(',') !== 'kanban,protegidos') return invalida('as chaves são o kanban e o protegidos, e nenhuma outra')
  if (typeof c.kanban !== 'boolean') return invalida('o kanban não é true nem false')
  if (!Array.isArray(c.protegidos) || !c.protegidos.every(globValido)) return invalida('o protegidos não é uma lista de globs só com o **, o * e o ?')
  return { ok: true, kanban: c.kanban, protegidos: c.protegidos }
}

// A PRUMO_DONOS, lida como no producao.yml: as contas separadas por vírgulas ou espaços, sem
// diferenciar maiúsculas.
export const lerDonos = (texto) => new Set((texto ?? '').split(/[,\s]+/).filter(Boolean).map((d) => d.toLowerCase()))

// O que falta no corpo: a «Verificação»; depois da linha dela, os «Residuais», o «Risco» e o «Como
// desfazer»; no kanban, o Closes.
export function faltasDoCorpo(corpo, kanban) {
  const texto = corpo ?? ''
  const linhas = texto.split('\n')
  const i = linhas.findIndex((l) => hasVerification(l))
  const faltas = []
  if (i < 0) faltas.push('a «Verificação»')
  else {
    const resto = linhas.slice(i + 1).join('\n')
    if (!/residua/i.test(resto)) faltas.push('os «Residuais»')
    if (!/\briscos?\b|\brisks?\b/i.test(resto)) faltas.push('o «Risco»')
    if (!/como desfazer|\bundo\b|rollback/i.test(resto)) faltas.push('o «Como desfazer»')
  }
  if (kanban && !hasCloses(texto)) faltas.push('o Closes')
  return faltas
}

const REGISTRO_RE = /^prumo-portao: pr=(\d+) patch=(\S+) base=(\S+) head=(\S+)$/
export const registro = ({ pr, patch, base, head }) => `prumo-portao: pr=${pr} patch=${patch} base=${base} head=${head}`

// O título é «<estado>: <os códigos>», ou só «verde».
function lerTitulo(titulo) {
  const m = /^(verde|em andamento|vermelho)(?:: (.+))?$/.exec(titulo ?? '')
  return m ? { estado: m[1], codigos: m[2] ? m[2].split(', ') : [] } : { estado: '', codigos: [] }
}

// Uma falha da API: o status de erro, a chamada que não respondeu ou o corpo ilegível. Vira a trava
// api, e não a saída 1.
// O status é o da resposta fora do 2xx, que o freio.mjs lê (o 404 do workflow que não existe).
class ErroApi extends Error {
  constructor(mensagem, status) {
    super(mensagem)
    this.status = status
  }
}
class ErroCota extends Error {}
const semQuery = (caminho) => caminho.replace(/^https:\/\/api\.github\.com/, '').replace(/\?.*/, '')

function cliente({ fetch, env }) {
  const base = `/repos/${env.GITHUB_REPOSITORY}`
  let restante = Infinity
  async function chamar(metodo, caminho, { corpo, aceita, leitura = true } = {}) {
    // Abaixo da cota mínima, o portão para de ler (seção 2.3). As escritas seguem.
    if (leitura && restante < COTA_MINIMA) throw new ErroCota(`a cota da API está em ${restante}`)
    const url = caminho.startsWith('https://') ? caminho : `https://api.github.com${caminho}`
    const headers = { authorization: `Bearer ${env.GH_TOKEN}`, accept: aceita ?? 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
    if (corpo) headers['content-type'] = 'application/json'
    let r
    try {
      r = await fetch(url, { method: metodo, headers, body: corpo ? JSON.stringify(corpo) : undefined })
    } catch (e) {
      throw new ErroApi(`${metodo} ${semQuery(caminho)} não respondeu (${e.message})`)
    }
    const sobra = r.headers.get('x-ratelimit-remaining')
    if (sobra != null && sobra !== '') restante = Number(sobra)
    return r
  }
  // O corpo da resposta, que pode chegar cortado ou fora do JSON.
  async function corpo(r, caminho, comoTexto = false) {
    try {
      return comoTexto ? await r.text() : await r.json()
    } catch {
      throw new ErroApi(`GET ${semQuery(caminho)} respondeu um corpo ilegível`)
    }
  }
  async function ler(caminho, aceita) {
    const r = await chamar('GET', caminho, { aceita })
    if (!r.ok) throw new ErroApi(`GET ${semQuery(caminho)} respondeu ${r.status}`, r.status)
    return r
  }
  async function json(caminho) {
    const c = await corpo(await ler(caminho), caminho)
    if (!c || typeof c !== 'object') throw new ErroApi(`GET ${semQuery(caminho)} respondeu um corpo fora do formato`)
    return c
  }
  // O texto cru de um arquivo, pelo Accept raw, sem o limite de 1 MB do JSON.
  async function texto(caminho) {
    return corpo(await ler(caminho, 'application/vnd.github.raw+json'), caminho, true)
  }
  // Todas as páginas, pelo link rel="next". O campo é o da lista quando a página é um objeto, como o
  // check_runs.
  async function paginas(caminho, campo, teto = Infinity) {
    const itens = []
    let url = caminho
    while (url && itens.length < teto) {
      const r = await ler(url)
      const c = await corpo(r, caminho)
      const lista = campo ? c?.[campo] : c
      if (!Array.isArray(lista)) throw new ErroApi(`GET ${semQuery(caminho)} respondeu um corpo fora do formato`)
      itens.push(...lista)
      url = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get('link') ?? '')?.[1]
    }
    return itens
  }
  return { base, chamar, corpo, json, texto, paginas }
}

// O começo do patch (seção 2.5), no histórico dos registros do PR ordenado pelo started_at.
export function comecoDoPatch(historico, patch, head, agora) {
  if (patch === '-') {
    const noHead = historico.find((r) => r.head_sha === head)
    return noHead ? noHead.inicio : agora
  }
  if (!historico.length || historico.at(-1).patch !== patch) return agora
  let i = historico.length - 1
  while (i > 0 && historico[i - 1].patch === patch) i--
  return historico[i].inicio
}

// A ordem válida (seção 2.7): a label no PR agora, o labeled mais recente dela depois do marco, por
// uma conta da PRUMO_DONOS. Com a label revert, é a conferência 1 do revert verificado (D-S9-28).
function ordemValida(pr, timeline, donos, marco, label = ORDEM) {
  if (!pr.labels.some((l) => l.name === label)) return false
  const ev = timeline.filter((e) => e.event === 'labeled' && e.label?.name === label).at(-1)
  if (!ev) return false
  return donos.has((ev.actor?.login ?? '').toLowerCase()) && new Date(ev.created_at) > marco
}

// O started_at nulo é o de uma check run que ainda não começou: ela é a mais recente.
const inicio = (r) => (r.started_at ? new Date(r.started_at).getTime() : Infinity)
const porInicio = (a, b) => inicio(a) - inicio(b) || 0
const cronologica = (eventos) => [...eventos].sort((a, b) => new Date(a.created_at) - new Date(b.created_at))

// O regua é o mapa da .prumo/qualidade/ da base, do nome do arquivo para o texto (a prova do aperto).
// O carregarCatraca importa o catraca.mjs, opcional, só no PR que toca um arquivo dos globs. O
// carregarFreio importa o freio.mjs, opcional, uma vez por run, fora o PRUMO_FREIO em desligado (o
// docs/designs/freio.md, seção 7). Devolve { publicar, candidatos, freioLab }: o freioLab é o estado
// do smoke do lab (vermelho, verde ou sem-dados), que o job Smoke de novo do portao.yml lê.
export async function avaliar({ fetch, agora, patchId, env, config, ciYml, regua = {}, carregarCatraca = () => import('./catraca.mjs'), carregarFreio = () => import('./freio.mjs') }) {
  if (!env.PRUMO_CI_APP) throw new Error('falta o PRUMO_CI_APP, o app-slug do token: sem ele, o portão não reconhece os registros dele')
  const api = cliente({ fetch, env })
  const publicar = []
  const nosso = (r) => r.name === NOME && r.app?.slug === env.PRUMO_CI_APP
  const doActions = (r) => r.app?.id === ACTIONS
  const baseSha = env.GITHUB_SHA ?? ''

  let padrao, prs
  try {
    padrao = (await api.json(api.base)).default_branch
    prs = await api.paginas(`${api.base}/pulls?state=open&base=${encodeURIComponent(padrao)}&per_page=100`)
  } catch (e) {
    if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
    console.log(`::warning::o portão não leu a lista dos PRs: ${e.message}. A próxima run lê de novo.`)
    return { publicar, candidatos: [], freioLab: 'sem-dados' }
  }

  // O freio automático: a ponta e as fontes, lidas uma vez, antes do laço dos PRs.
  const freio = await lerFreio()
  const cfg = lerConfig(config)
  const globs = [...PROTEGIDOS, ...cfg.protegidos].map(globRegex)
  const semCi = ciYml == null || !SEM_CI.test(ciYml)
  const donos = lerDonos(env.PRUMO_DONOS)
  const porHead = new Map()
  for (const pr of prs) porHead.set(pr.head.sha, [...(porHead.get(pr.head.sha) ?? []), pr.number])
  const suites = new Map()
  const avaliados = []
  let semCota = false
  // O módulo do catraca.mjs: undefined antes da primeira importação, null quando ela falha, com o
  // motivo em semCatraca.
  let catraca
  let semCatraca

  for (const pr of prs) {
    const n = pr.number
    const head = pr.head.sha
    let leitura
    if (!semCota) {
      try {
        leitura = await lerPr(pr)
      } catch (e) {
        if (e instanceof ErroCota) semCota = true
        else if (!(e instanceof ErroApi)) throw e
        leitura = { erro: e }
      }
    }
    if (!leitura || leitura.erro) {
      // Na dúvida, não libera: em andamento, só com a trava api, num POST sem cancelar a anterior,
      // porque ler as check runs do head pode falhar também. O registro leva a trava api e fica
      // fora do histórico (comecoDoPatch), para uma falha passageira não derrubar a ordem do owner.
      const motivo = leitura?.erro?.message ?? 'a cota da API acabou antes deste PR'
      const travas = [{ codigo: 'api', alvo: `PR #${n}`, saida: `${motivo}: a próxima run lê de novo`, vermelha: false }]
      await publicarRun({ n, head, patch: leitura?.patch ?? '-', travas, anteriores: null })
      continue
    }
    const { arquivos, patch, timeline, commits, runs, mergeable, vermelhas, aperto } = leitura
    const travas = []
    const trava = (codigo, alvo, saida, vermelha = false) => travas.push({ codigo, alvo, saida, vermelha })

    const historico = [...runs.values()].flat().filter(nosso).map(lerRegistro).filter((r) => r && r.pr === n && !r.codigos.includes('api')).sort((a, b) => a.inicio - b.inicio)
    const comeco = comecoDoPatch(historico, patch, head, agora)

    // As vermelhas.
    if (semCi) trava('sem-ci', '.github/workflows/ci.yml', 'a main não tem a job «CI passed»: o owner mergeia pela tela o PR que a traz', true)
    const faltas = faltasDoCorpo(pr.body, cfg.kanban)
    if (faltas.length && pr.user?.login !== DEPENDABOT) trava('corpo', 'o corpo do PR', `falta ${faltas.join(', ')}: edite o corpo do PR`, true)
    const mesmos = porHead.get(head).filter((m) => m !== n)
    if (mesmos.length) trava('head-compartilhado', mesmos.map((m) => `PR #${m}`).join(', '), 'o mesmo head em outro PR aberto: um push num dos dois branches, ou feche o PR repetido', true)

    // As em andamento. Com o aperto provado, os arquivos da régua não pedem a ordem; sem ele, a
    // mensagem cita o primeiro motivo do compararRegua.
    const nomes = [...new Set(arquivos.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)))]
    let tocados = aperto?.aperto ? [] : nomes.filter((p) => DEPS.test(p) || REGISTRO.test(p) || globs.some((re) => re.test(p)))
    const motivo = aperto?.motivos[0] ? `. O PR não só aperta a régua: ${aperto.motivos[0]}` : ''
    // O código movido no glob (seção 10 do docs/designs/verificacao.md): só o filename do arquivo dos
    // globs liberado sai dos tocados. O que não libera leva o motivo na trava protegido dele.
    const notas = []
    const semGlobMovido = new Map()
    for (const f of arquivos.filter((f) => tocados.includes(f.filename) && GLOBS_DO_MAPA_RE.test(f.filename))) {
      const r = await provarGlobMovido(pr, f, arquivos)
      if (r.libera) {
        tocados = tocados.filter((p) => p !== f.filename)
        notas.push(...r.linhas)
      } else semGlobMovido.set(f.filename, `. O código movido no glob não vale: ${r.motivo}`)
    }
    const ordemDoPatch = ordemValida(pr, timeline, donos, comeco)
    if (tocados.length && !ordemDoPatch) for (const p of tocados) trava('protegido', p, `caminho protegido: ${ESPERA}${motivo}${semGlobMovido.get(p) ?? ''}`)
    if (pr.labels.some((l) => l.name === MERGE_MANUAL) && !ordemDoPatch) trava('merge-manual', MERGE_MANUAL, `a label merge:manual: ${ESPERA}`)
    const remocao = timeline.filter((e) => e.event === 'unlabeled' && ENDURECEM.has(e.label?.name)).at(-1)
    if (remocao && !ordemValida(pr, timeline, donos, new Date(remocao.created_at))) trava('endurece', remocao.label.name, `a label ${remocao.label.name} saiu do PR: ${ESPERA}`)
    if (env.PRUMO_AUTOMERGE === 'pausado') trava('freio', 'PRUMO_AUTOMERGE', 'o freio manual está ligado (PRUMO_AUTOMERGE=pausado): o owner o desliga')
    const ciHead = (runs.get(head) ?? []).filter((r) => doActions(r) && r.name === 'CI passed').sort(porInicio).at(-1)
    await travasDoFreio({ pr, timeline, arquivos, comeco, ciHead, checkRuns: runs.get(head) ?? [], trava, notas })
    if (vermelhas >= 3) trava('auto-fix', `${vermelhas} runs vermelhas`, `o Auto-fix parou na 3.ª run vermelha: ${ESPERA}. Abra uma issue para o owner e desarme o auto-merge (gh pr merge --disable-auto)`)
    if (arquivos.length >= TETO_ARQUIVOS || commits.length >= TETO_COMMITS) trava('grande-demais', `${arquivos.length} arquivos, ${commits.length} commits`, 'o PR chega ao teto da API (3.000 arquivos ou 250 commits): divida o PR')
    if (!cfg.ok) trava('config', '.prumo/qualidade/portao.json', `${cfg.motivo}: valem o kanban: false e só a lista do padrão, até a main ter o portao.json consertado`)

    const estado = await publicarRun({ n, head, patch, travas, notas, anteriores: (runs.get(head) ?? []).filter(nosso) })
    // A cancelada não conta, e vale a anterior do mesmo nome: a job pendente do próprio portão que a
    // concurrency substitui sai cancelled no head do PR do evento.
    const ultimasPorNome = new Map()
    for (const r of (runs.get(head) ?? []).filter((r) => doActions(r) && r.conclusion !== 'cancelled').sort(porInicio)) ultimasPorNome.set(r.name, r)
    avaliados.push({
      pr: n, head, estado, criado: new Date(pr.created_at), armado: pr.auto_merge != null, mergeable,
      ciHead, vermelhoNoHead: [...ultimasPorNome.values()].some((r) => VERMELHAS_NO_HEAD.has(r.conclusion)),
      dataDoHead: new Date(commits.find((c) => c.sha === head)?.commit?.committer?.date ?? 0),
    })
  }
  // Na dúvida, não atualiza: com um PR sem leitura, ele pode ser um armado que a espera seguraria.
  const semLeitura = publicar.some((p) => p.travas.includes('api'))
  return { publicar, candidatos: semLeitura ? [] : candidatos(avaliados, agora), freioLab: freio.lab?.estado ?? 'sem-dados' }

  // O freio automático (docs/designs/freio.md, seções 2 e 7): carrega o freio.mjs e lê a ponta da
  // branch padrão, a fonte da produção, a do lab e as linhas 1 e 4 da conformidade. As notas vão para o
  // resumo de cada PR, sem repetir; a do workflow que não existe vai só para o log, porque é o projeto
  // que não copiou a fonte. Uma falha de leitura vira a trava api em todo PR (D-S9-11).
  async function lerFreio() {
    if (env.PRUMO_FREIO === 'desligado') return { notas: ['o freio automático está desligado (PRUMO_FREIO=desligado)'] }
    let modulo
    try {
      modulo = await carregarFreio()
      const faltam = ['lerFonte', 'tagDoSmoke', 'conferirRevert', 'horaSp', 'runsDaMain', 'doJob', 'doSmoke', 'conferirVerificador'].filter((f) => typeof modulo[f] !== 'function')
      if (faltam.length) return { notas: [`o freio automático está fora: o freio.mjs não exporta a ${faltam.join(', a ')}`] }
    } catch (e) {
      const falta = e?.code === 'ERR_MODULE_NOT_FOUND' && /^Cannot find module '[^']*freio\.mjs'/.test(e.message)
      return { notas: [falta ? 'o freio automático não está instalado (falta o freio.mjs)' : `o freio automático está fora: o freio.mjs não carregou (${e?.message})`] }
    }
    const repo = env.GITHUB_REPOSITORY
    const apiFreio = { json: api.json, paginas: api.paginas }
    const notas = []
    const anotar = (fonte) => {
      if (fonte.ausente) for (const nota of fonte.notas) console.log(nota)
      else for (const nota of fonte.notas) if (!notas.includes(nota)) notas.push(nota)
    }
    try {
      const ponta = (await api.json(`${api.base}/branches/${encodeURIComponent(padrao)}`)).commit?.sha
      if (!ponta) throw new ErroApi(`GET ${api.base}/branches/${padrao} não trouxe o commit da ponta`)
      const producao = await modulo.lerFonte({ api: apiFreio, repo, padrao, ponta, fonte: 'producao' })
      console.log(`O smoke da produção: ${producao.estado}.`)
      anotar(producao)
      const tag = producao.estado === 'vermelho' ? await lerTag(modulo, apiFreio, repo, producao.run) : null
      // O smoke do lab (seção 6): as páginas vermelhas são as do run decidido mais novo.
      const decidirLab = modulo.doSmoke({ api: apiFreio, repo })
      const lab = await modulo.lerFonte({ api: apiFreio, repo, padrao, ponta, fonte: 'lab', decidir: decidirLab })
      console.log(`O smoke do lab: ${lab.estado}.`)
      anotar(lab)
      const vermelhas = lab.estado === 'vermelho' ? await decidirLab.vermelhas(lab.run) : []
      const contexto = { modulo, apiFreio, repo, ponta, anotar }
      const linha1 = await lerLinha1({ ...contexto, lab })
      const linha4 = await lerLinha4(contexto)
      return { modulo, apiFreio, repo, ponta, producao, tag, lab, vermelhas, linha1, linha4, notas }
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      console.log(`::warning::o freio automático não leu as fontes: ${e.message}. A próxima run lê de novo.`)
      return { erro: e, notas: [] }
    }
  }

  // A linha n da conformidade em pausa (seção 7): o passo dela vermelho no run decidido mais novo,
  // começado há até 8 dias (D-S9-19). Devolve a fonte, com a data do run, ou null.
  async function lerLinha({ modulo, apiFreio, repo, ponta, anotar, n }) {
    const linha = await modulo.lerFonte({ api: apiFreio, repo, padrao, ponta, fonte: 'conformidade', linha: n })
    console.log(`A linha ${n} da conformidade: ${linha.estado}.`)
    anotar(linha)
    if (!linha.run) return null
    const data = modulo.horaSp(linha.run.run_started_at).slice(0, 5)
    if (agora - new Date(linha.run.run_started_at) > IDADE_CONFORMIDADE) {
      anotar({ notas: [`a conformidade não roda desde ${data}`] })
      return null
    }
    return linha.estado === 'vermelho' ? { ...linha, data } : null
  }

  // A linha 1 (seção 7): a pausa solta quando o smoke do lab decide verde num run começado depois do
  // run da conformidade (D-S9-31), pelo estado de agora do lab. Sem a fonte do lab, ela segue até o
  // próximo run da conformidade, a ordem ou o PRUMO_FREIO. Devolve o começo do episódio da linha e a
  // data do run, ou null.
  async function lerLinha1({ lab, ...contexto }) {
    const linha = await lerLinha({ ...contexto, n: 1 })
    if (!linha) return null
    if (lab.estado === 'verde' && new Date(lab.run.run_started_at) > new Date(linha.run.run_started_at)) {
      console.log('A linha 1 solta: o smoke do lab decidiu verde depois do run da conformidade.')
      return null
    }
    return { inicio: linha.inicio, data: linha.data }
  }

  // A linha 4 (seção 7): freia com o «CI passed» da ponta vermelho ou sem decisão (D-S9-31). Devolve o
  // começo do episódio da linha e a data do run, ou null.
  async function lerLinha4(contexto) {
    const linha = await lerLinha({ ...contexto, n: 4 })
    if (!linha) return null
    const { modulo, apiFreio, repo, ponta } = contexto
    const ci = await ciDaPonta(modulo, apiFreio, repo, ponta)
    console.log(`O «CI passed» da ponta: ${ci ?? 'sem decisão'}.`)
    return ci === 'verde' ? null : { inicio: linha.inicio, data: linha.data }
  }

  // O «CI passed» da ponta: o veredito do run mais novo do ci.yml no push dela que decide, ou null.
  async function ciDaPonta(modulo, apiFreio, repo, ponta) {
    const runs = await modulo.runsDaMain({ api: apiFreio, repo, padrao, fonte: 'ci', headSha: ponta })
    const decidir = modulo.doJob({ api: apiFreio, repo, job: modulo.FONTES.ci.job, passo: null })
    for (const r of runs ?? []) {
      const v = await decidir(r)
      if (v) return v
    }
    return null
  }

  // A tag da release que o smoke conferiu só aparece na mensagem: a leitura que falha cai na «última
  // release», sem a trava api, para não fechar as saídas do freio (o revert e a ordem).
  async function lerTag(modulo, apiFreio, repo, run) {
    try {
      return await modulo.tagDoSmoke({ api: apiFreio, repo, run })
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      console.log(`::warning::o portão não leu a release do smoke da produção: ${e.message}`)
      return null
    }
  }

  // As travas de freio automático deste run, as mesmas em todo PR: uma por fonte vermelha e, na
  // conformidade, uma por linha em pausa, com o começo do episódio dela, que a ordem válida usa como
  // marco. A ordem é a da tabela da seção 7: a produção, a linha 1, a linha 4 e o lab.
  function travasAutomaticas() {
    const { horaSp } = freio.modulo
    const automaticas = []
    if (freio.producao.estado === 'vermelho') {
      const hora = horaSp(freio.producao.inicio)
      const release = freio.tag ?? 'última release'
      automaticas.push({
        codigo: 'freio-producao', alvo: `/health da ${release}`, inicio: new Date(freio.producao.inicio),
        saida: `o smoke da produção está vermelho na ${release} desde ${hora}. Passam o revert verificado e a ordem-do-owner posta depois de ${hora}. O freio sai quando o /health volta a ficar verde`,
      })
    }
    if (freio.linha1) {
      const hora = horaSp(freio.linha1.inicio)
      automaticas.push({
        codigo: 'freio-conformidade', alvo: 'linha 1 (falha-no-lab)', inicio: new Date(freio.linha1.inicio),
        saida: `a conformidade de ${freio.linha1.data} pausou a linha 1; o resumo do run tem os números. Passam o revert verificado e a ordem-do-owner posta depois de ${hora}. O freio sai com o smoke do lab verde, ou no próximo run da conformidade`,
      })
    }
    if (freio.linha4) {
      const hora = horaSp(freio.linha4.inicio)
      automaticas.push({
        codigo: 'freio-conformidade', alvo: 'linha 4 (testes-na-main)', inicio: new Date(freio.linha4.inicio), deixaVerdes: true,
        saida: `a conformidade de ${freio.linha4.data} pausou a linha 4, e a ponta da main está vermelha. Passam o revert verificado, o PR que deixa verdes os testes da main e a ordem-do-owner posta depois de ${hora}. O freio sai com a ponta verde`,
      })
    }
    if (freio.lab.estado === 'vermelho') {
      const hora = horaSp(freio.lab.inicio)
      automaticas.push({
        codigo: 'freio-lab', alvo: `prumo/smoke em ${freio.lab.run.head_sha.slice(0, 7)}`, inicio: new Date(freio.lab.inicio), deixaPassar: true,
        saida: `o smoke do lab está vermelho nas páginas ${freio.vermelhas.join(', ')} desde ${hora}. Passam o revert verificado, o PR cujo prumo/verificador dá essas páginas verdes, e a ordem-do-owner posta depois de ${hora}`,
      })
    }
    return automaticas
  }

  // As travas do freio automático de um PR (seção 7), depois do freio manual: a falha de leitura das
  // fontes, a freio-producao, a freio-conformidade das linhas 1 e 4, a freio-lab, o revert verificado,
  // que tira as travas de freio automático, a ordem válida, que tira só a trava da fonte dela, com o
  // marco no mais novo entre o começo do patch e o começo do episódio (D-S9-2), o PR que deixa verdes os
  // testes da main, só na trava da linha 4, e o PR que o freio deixa passar, só na freio-lab. O freio
  // manual não sai por nenhuma delas (D-S9-3).
  async function travasDoFreio({ pr, timeline, arquivos, comeco, ciHead, checkRuns, trava, notas }) {
    if (freio.erro) trava('api', 'o freio automático', `o freio não leu as fontes (${freio.erro.message}): a próxima run lê de novo`)
    if (!freio.modulo) return
    const automaticas = travasAutomaticas()
    if (!automaticas.length) return
    let revert = null
    if (pr.labels.some((l) => l.name === REVERT)) {
      if (!ordemValida(pr, timeline, donos, comeco, REVERT)) revert = { ok: false, motivo: 'a label revert não foi posta por um dono depois do último push que mudou o patch' }
      else {
        try {
          revert = await freio.modulo.conferirRevert({ api: freio.apiFreio, repo: freio.repo, ponta: freio.ponta, corpo: pr.body, arquivosPr: arquivos, linhasDoPatch })
        } catch (e) {
          if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
          trava('api', `PR #${pr.number}`, `o revert não foi conferido (${e.message}): a próxima run lê de novo`)
        }
      }
    }
    if (revert?.ok) {
      notas.push(`revert verificado de ${revert.sha.slice(0, 7)} (#${revert.alvo}): as linhas desfeitas conferem; a posição no arquivo não é conferida`)
      return
    }
    for (const t of automaticas) {
      if (ordemValida(pr, timeline, donos, new Date(Math.max(comeco, t.inicio)))) continue
      if (t.deixaVerdes && (await deixaVerdesOsTestes({ pr, ciHead, trava, notas }))) continue
      if (t.deixaPassar && (await deixaPassarOLab({ pr, arquivos, checkRuns, trava, notas }))) continue
      trava(t.codigo, t.alvo, `${t.saida}${revert ? `. O revert não passa: ${revert.motivo}` : ''}`)
    }
  }

  // O PR que o freio do lab deixa passar (seção 6): nenhum arquivo do PR, pelos dois nomes, no
  // .github/** ou num **/verify-*/** (D-S9-23), sem API, e as conferências 1 a 4 do conferirVerificador
  // do freio.mjs, sobre as check runs do head já lidas. O motivo de não passar vai para o log; a falha de
  // uma leitura vira a trava api do PR.
  async function deixaPassarOLab({ pr, arquivos, checkRuns, trava, notas }) {
    const n = pr.number
    const fora = arquivos.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)).find((p) => FORA_DO_LAB.some((re) => re.test(p)))
    if (fora) {
      console.log(`PR #${n}: o freio do lab não o deixa passar: o PR toca o ${fora} (D-S9-23).`)
      return false
    }
    const sha = freio.lab.run.head_sha
    let r
    try {
      r = await freio.modulo.conferirVerificador({ api: freio.apiFreio, repo: freio.repo, head: pr.head.sha, checkRuns, sha, paginas: freio.vermelhas })
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      trava('api', `PR #${n}`, `o prumo/verificador do head não foi conferido (${e.message}): a próxima run lê de novo`)
      return false
    }
    if (!r.ok) {
      console.log(`PR #${n}: o freio do lab não o deixa passar: ${r.motivo}.`)
      return false
    }
    notas.push(`o PR passa pelo freio do lab: o prumo/verificador do head dá verdes as páginas ${freio.vermelhas.join(', ')}, vermelhas no smoke em ${sha.slice(0, 7)}`)
    return true
  }

  // O PR que deixa verdes os testes da main (seção 7): o «CI passed» mais novo do head é success, e o
  // head está à frente da ponta (o behind_by 0). A falha do compare vira a trava api do PR.
  async function deixaVerdesOsTestes({ pr, ciHead, trava, notas }) {
    if (ciHead?.conclusion !== 'success') return false
    let c
    try {
      c = await api.json(`${api.base}/compare/${freio.ponta}...${pr.head.sha}`)
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      trava('api', `PR #${pr.number}`, `o head não foi comparado com a ponta da main (${e.message}): a próxima run lê de novo`)
      return false
    }
    if (c.behind_by !== 0) return false
    notas.push(`o PR deixa verdes os testes da main: o «CI passed» do head está verde, e o head está à frente da ponta ${freio.ponta.slice(0, 7)}`)
    return true
  }

  async function lerPr(pr) {
    const n = pr.number
    const leitura = { patch: '-' }
    leitura.arquivos = await api.paginas(`${api.base}/pulls/${n}/files?per_page=100`, null, TETO_ARQUIVOS)
    const caminhoDiff = `${api.base}/pulls/${n}`
    const r = await api.chamar('GET', caminhoDiff, { aceita: 'application/vnd.github.diff' })
    if (r.status !== 406) {
      if (!r.ok) throw new ErroApi(`GET ${caminhoDiff} (o diff) respondeu ${r.status}`)
      const diff = await api.corpo(r, caminhoDiff, true)
      leitura.patch = diff ? patchId(diff) || '-' : '-'
    }
    leitura.timeline = cronologica((await api.paginas(`${api.base}/issues/${n}/timeline?per_page=100`)).filter((e) => e.event === 'labeled' || e.event === 'unlabeled'))
    leitura.commits = await api.paginas(`${api.base}/pulls/${n}/commits?per_page=100`, null, TETO_COMMITS)
    const shas = [...new Set([...leitura.commits.map((c) => c.sha), pr.head.sha])]
    leitura.runs = new Map()
    for (const sha of shas) leitura.runs.set(sha, await api.paginas(`${api.base}/commits/${sha}/check-runs?filter=all&per_page=100`, 'check_runs'))
    if (pr.auto_merge != null) leitura.mergeable = (await api.json(`${api.base}/pulls/${n}`)).mergeable_state
    leitura.vermelhas = await contarTeto(pr, leitura.timeline, leitura.runs)
    leitura.aperto = await provarAperto(pr, leitura.arquivos)
    return leitura
  }

  // A prova do aperto (docs/designs/catraca.md, seção 13): quando todo arquivo do PR, pelos dois
  // nomes, está na .prumo/qualidade/ e o PRUMO_APERTO não é desligado, compara a régua da base com a
  // do PR, que é a da base com as mudanças dele, lidas na ponta do PR. Fora disso, null.
  async function provarAperto(pr, arquivos) {
    // Só o arquivo direto na pasta se prova: o de uma subpasta não é da régua, e o listar não o vê.
    const dentro = (p) => p.startsWith(`${QUALIDADE}/`) && !p.slice(QUALIDADE.length + 1).includes('/')
    if (env.PRUMO_APERTO === 'desligado' || !arquivos.every((f) => dentro(f.filename) && (!f.previous_filename || dentro(f.previous_filename)))) return null
    const nome = (p) => p.slice(QUALIDADE.length + 1)
    // Os mapas sem protótipo: o nome vem do autor do PR, e um __proto__ não pode sumir na atribuição.
    const daBase = Object.assign(Object.create(null), regua)
    const doPr = Object.assign(Object.create(null), regua)
    for (const f of arquivos) {
      const saiu = f.status === 'removed' ? f.filename : f.status === 'renamed' ? f.previous_filename : null
      if (saiu == null) continue
      // O que sai e a régua da base não tem não se prova.
      if (!Object.hasOwn(doPr, nome(saiu))) return null
      delete doPr[nome(saiu)]
    }
    for (const f of arquivos.filter((f) => f.status !== 'removed')) {
      const caminho = f.filename.split('/').map(encodeURIComponent).join('/')
      doPr[nome(f.filename)] = await api.texto(`${api.base}/contents/${caminho}?ref=${pr.head.sha}`)
    }
    return compararRegua(daBase, doPr)
  }

  // A leitura do código movido no glob: o status, o catraca.mjs, a merge-base pelo compare e os dois
  // globs.json, como dados. Uma leitura que falha deixa o arquivo protegido, sem a trava api.
  async function provarGlobMovido(pr, f, arquivos) {
    if (f.status === 'removed' || f.status === 'renamed') return { libera: false, motivo: `o arquivo dos globs foi ${f.status === 'removed' ? 'apagado' : 'renomeado'}` }
    if (catraca === undefined) {
      try {
        catraca = await carregarCatraca()
        const faltam = ['casarMovidas', 'normalizar', 'linguagem'].filter((f) => typeof catraca[f] !== 'function')
        if (faltam.length) [catraca, semCatraca] = [null, `o catraca.mjs não exporta a ${faltam.join(', a ')}`]
      } catch (e) {
        catraca = null
        semCatraca = e?.code === 'ERR_MODULE_NOT_FOUND' && /^Cannot find module '[^']*catraca\.mjs'/.test(e.message) ? 'sem catraca.mjs' : `o catraca.mjs não carregou (${e?.message})`
      }
    }
    if (!catraca) return { libera: false, motivo: semCatraca }
    let globsBase, globsHead
    try {
      const mergeBase = (await api.json(`${api.base}/compare/${pr.base.sha}...${pr.head.sha}`)).merge_base_commit?.sha
      if (!mergeBase) throw new ErroApi('o compare não trouxe o merge_base_commit')
      const caminho = f.filename.split('/').map(encodeURIComponent).join('/')
      globsBase = await api.texto(`${api.base}/contents/${caminho}?ref=${mergeBase}`)
      globsHead = await api.texto(`${api.base}/contents/${caminho}?ref=${pr.head.sha}`)
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      return { libera: false, motivo: `a leitura falhou (${e.message})` }
    }
    return globMovido({ globsBase, globsHead, arquivos, catraca })
  }

  // O teto do Auto-fix (seção 2.4): as runs vermelhas do Auto-fix depois do marco do teto, sem as de
  // uma check suite cancelada.
  async function contarTeto(pr, timeline, runs) {
    const ordem = pr.labels.some((l) => l.name === ORDEM) &&
      timeline.filter((e) => e.event === 'labeled' && e.label?.name === ORDEM && donos.has((e.actor?.login ?? '').toLowerCase())).at(-1)
    const marco = new Date(ordem ? ordem.created_at : pr.created_at)
    let conta = 0
    for (const r of [...runs.values()].flat()) {
      if (!doActions(r) || !AUTO_FIX.has(r.name) || !VERMELHAS_DO_TETO.has(r.conclusion) || !(new Date(r.started_at) > marco)) continue
      const id = r.check_suite?.id
      if (id != null && !suites.has(id)) suites.set(id, (await api.json(`${api.base}/check-suites/${id}`)).conclusion)
      if (suites.get(id) !== 'cancelled') conta++
    }
    return conta
  }

  // A publicação (seção 2.6). Devolve o estado.
  // As notas são as linhas glob-movido, que não são travas e vêm depois delas no texto.
  async function publicarRun({ n, head, patch, travas, notas = [], anteriores }) {
    const estado = travas.some((t) => t.vermelha) ? 'vermelho' : travas.length ? 'em andamento' : 'verde'
    const codigos = [...new Set(travas.map((t) => t.codigo))]
    const titulo = codigos.length ? `${estado}: ${codigos.join(', ')}` : 'verde'
    const reg = registro({ pr: n, patch, base: baseSha, head })
    const summary = `${reg}\n\n${codigos.length ? 'As travas estão no texto, uma por linha.' : 'Nenhuma trava vale.'}` +
      (freio.notas.length ? `\n\n${freio.notas.join('\n')}` : '')
    const text = travas.slice(0, MAX_LINHAS).map((t) => `trava=${t.codigo} · ${t.alvo} · ${t.saida}`).join('\n') +
      (travas.length > MAX_LINHAS ? `\n… e mais ${travas.length - MAX_LINHAS} linhas` : '') +
      (notas.length ? `${travas.length ? '\n' : ''}${notas.join('\n')}` : '')
    const output = text ? { title: titulo, summary, text } : { title: titulo, summary }
    const fim = estado === 'verde' ? { status: 'completed', conclusion: 'success', completed_at: agora.toISOString() }
      : estado === 'vermelho' ? { status: 'completed', conclusion: 'failure', completed_at: agora.toISOString() }
        : { status: 'in_progress' }
    const meus = (anteriores ?? []).map((r) => ({ run: r, reg: lerRegistro(r) })).filter((x) => x.reg && x.reg.pr === n).sort((a, b) => a.reg.inicio - b.reg.inicio)
    const ultimo = meus.at(-1)
    const novo = anteriores == null || !ultimo || ultimo.reg.estado !== estado || ultimo.reg.codigos.join(',') !== codigos.join(',') ||
      ultimo.reg.patch !== patch || ultimo.reg.base !== baseSha || agora - ultimo.reg.inicio > SETE_DIAS
    if (novo) {
      for (const { run } of meus) {
        if (run.status === 'completed') continue
        await escrever('PATCH', `${api.base}/check-runs/${run.id}`, { status: 'completed', conclusion: 'cancelled', completed_at: agora.toISOString() })
      }
      await escrever('POST', `${api.base}/check-runs`, { name: NOME, head_sha: head, started_at: agora.toISOString(), ...fim, output })
    } else if (ultimo.run.output?.title !== titulo || ultimo.run.output?.summary !== summary || (ultimo.run.output?.text ?? '') !== text) {
      await escrever('PATCH', `${api.base}/check-runs/${ultimo.run.id}`, { output })
    }
    publicar.push({ pr: n, head, estado, travas: codigos, novo })
    console.log(`PR #${n}: ${titulo}${novo ? '' : ' (a mesma check run)'}`)
    return estado
  }

  async function escrever(metodo, caminho, corpo) {
    try {
      const r = await api.chamar(metodo, caminho, { corpo, leitura: false })
      if (!r.ok) console.log(`::warning::${metodo} ${caminho} respondeu ${r.status}`)
    } catch (e) {
      if (!(e instanceof ErroApi)) throw e
      console.log(`::warning::${e.message}`)
    }
  }

  function lerRegistro(r) {
    const m = REGISTRO_RE.exec((r.output?.summary ?? '').split('\n')[0])
    if (!m) return null
    const { estado, codigos } = lerTitulo(r.output?.title)
    return { pr: Number(m[1]), patch: m[2], base: m[3], head: m[4], head_sha: r.head_sha, inicio: new Date(r.started_at), estado, codigos }
  }
}

// Os candidatos do atualizador (seção 2.8): os armados atrás da main, com o portão verde e nenhum
// check do 15368 vermelho no head (sem contar o cancelado), do mais antigo para o mais novo. A lista sai vazia enquanto um
// armado em dia com a main espera o CI (menos de 1 hora) ou acabou de ficar verde (menos de 10 min).
export function candidatos(avaliados, agora) {
  const armados = avaliados.filter((a) => a.armado)
  const esperando = armados.some((a) => {
    if (a.mergeable === 'behind') return false
    const ci = a.ciHead
    if (!ci || !ci.started_at) return agora - a.dataDoHead < HORA
    if (ci.status !== 'completed') return agora - new Date(ci.started_at) < HORA
    return ci.conclusion === 'success' && a.estado === 'verde' && agora - new Date(ci.completed_at) < 10 * MINUTO
  })
  if (esperando) return []
  return armados.filter((a) => a.mergeable === 'behind' && a.estado === 'verde' && !a.vermelhoNoHead)
    .sort((a, b) => a.criado - b.criado).map(({ pr, head }) => ({ pr, head }))
}

// O atualizador: um update por run, o primeiro candidato que o GitHub aceitar.
export async function atualizar({ fetch, env, candidatos }) {
  const api = cliente({ fetch, env })
  for (const { pr, head } of candidatos) {
    let r
    try {
      r = await api.chamar('PUT', `${api.base}/pulls/${pr}/update-branch`, { corpo: { expected_head_sha: head }, leitura: false })
    } catch (e) {
      if (!(e instanceof ErroApi)) throw e
      console.log(`::warning::${e.message}. Sigo para o próximo.`)
      continue
    }
    if (r.ok) {
      console.log(`O PR #${pr} foi atualizado com a branch padrão.`)
      return pr
    }
    const motivo = (await r.json().catch(() => ({}))).message ?? ''
    console.log(`::warning::o GitHub recusou atualizar o PR #${pr} (${r.status}${motivo ? `: ${motivo}` : ''}). Sigo para o próximo.`)
  }
  return null
}

// A linha de comando: liga as funções ao fetch global, ao relógio, ao git patch-id e aos arquivos
// do checkout. O listar(pasta) devolve os nomes dos arquivos da pasta, sem as subpastas, ou [] sem
// ela, e monta a régua da base. O avaliar escreve o candidatos e o freio_lab em toda saída, no mínimo
// como [] e sem-dados.
export async function rodar(modo, { fetch, agora, patchId, env, ler, listar = () => [], escreverOutput }) {
  if (modo === 'avaliar') {
    let lista = []
    let freioLab = 'sem-dados'
    try {
      const regua = Object.fromEntries(listar(QUALIDADE).map((nome) => [nome, ler(`${QUALIDADE}/${nome}`)]))
      const r = await avaliar({ fetch, agora, patchId, env, config: ler('.prumo/qualidade/portao.json'), ciYml: ler('.github/workflows/ci.yml'), regua })
      lista = r.candidatos
      freioLab = r.freioLab
      return 0
    } catch (e) {
      console.error(`::error::o portão falhou: ${e.stack ?? e}`)
      return 1
    } finally {
      escreverOutput(`candidatos=${JSON.stringify(lista)}\n`)
      escreverOutput(`freio_lab=${freioLab}\n`)
    }
  }
  if (modo === 'atualizar') {
    try {
      await atualizar({ fetch, env, candidatos: JSON.parse(env.CANDIDATOS ?? '[]') })
      return 0
    } catch (e) {
      console.error(`::error::o atualizador falhou: ${e.stack ?? e}`)
      return 1
    }
  }
  console.error('uso: node portao.mjs avaliar | atualizar')
  return 2
}

export const gitPatchId = (diff) =>
  execFileSync('git', ['patch-id', '--verbatim'], { input: diff, encoding: 'utf8', maxBuffer: 1 << 30 }).split(' ')[0]

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await rodar(process.argv[2], {
    fetch: globalThis.fetch,
    agora: new Date(),
    patchId: gitPatchId,
    env: process.env,
    ler: (caminho) => {
      try {
        return readFileSync(caminho, 'utf8')
      } catch (e) {
        if (e.code === 'ENOENT') return null
        throw e
      }
    },
    listar: (pasta) => {
      try {
        return readdirSync(pasta, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name)
      } catch (e) {
        if (e.code === 'ENOENT') return []
        throw e
      }
    },
    escreverOutput: (linha) => (process.env.GITHUB_OUTPUT ? appendFileSync(process.env.GITHUB_OUTPUT, linha) : process.stdout.write(linha)),
  })
}
