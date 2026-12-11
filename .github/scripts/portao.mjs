#!/usr/bin/env node
// The prumo's gate (the prumo/portao check run), from S2a: the docs/designs/servidor-construcao.md of
// guedesdiogo/prumo, section 2, with the tightening proof of docs/designs/catraca.md, section 13. Copy it to
// .github/scripts/portao.mjs, with regua.mjs in .github/scripts/regua.mjs,
// .github/workflows/portao.yml and .prumo/qualidade/portao.json. It runs on Node 22 or newer, only
// with the Node modules and the global fetch. It reads everything through the API, with the CI app's token, and runs
// nothing from a PR's head. catraca.mjs in .github/scripts/ is optional and turns on the guard of code
// moved into the glob (docs/designs/verificacao.md, section 10). freio.mjs in .github/scripts/ is also
// optional and turns on the automatic brake (docs/designs/freio.md, S9); the lab brake reads the records
// through the S6 verificador.mjs, which freio.mjs loads when it is in the folder.
//
//   node .github/scripts/portao.mjs avaliar    publishes prumo/portao on the head of each open PR against
//                                              the default branch and writes the outputs candidatos and
//                                              freio_lab (the state of the lab smoke)
//   node .github/scripts/portao.mjs atualizar  updates with the default branch the first of the
//                                              CANDIDATOS that GitHub accepts
//
// The env: GH_TOKEN, GITHUB_REPOSITORY and GITHUB_SHA (the tip of main in the checkout); in avaliar, also
// PRUMO_CI_APP (the token's app slug), PRUMO_DONOS, PRUMO_AUTOMERGE, PRUMO_APERTO and
// PRUMO_FREIO; in atualizar, CANDIDATOS. The exit code is 0 when it published, in progress and red
// included, and 1 only on an error of the script itself. An API failure becomes the api guard.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { compararRegua, globRegex, globValido } from './regua.mjs'

export { globRegex, globValido } from './regua.mjs'

export const NOME = 'prumo/portao'
// The GitHub Actions app: the «CI passed», the «Revisão IA» and the prumo/verificador that count come from it.
export const ACTIONS = 15368
const AUTO_FIX = new Set(['CI passed', 'Revisão IA', 'prumo/verificador'])
const VERMELHAS_DO_TETO = new Set(['failure', 'timed_out'])
const VERMELHAS_NO_HEAD = new Set(['failure', 'timed_out', 'action_required', 'startup_failure'])
const COTA_MINIMA = 200
// The API lists up to 3,000 files and 250 commits per PR. At the cap, it does not say whether there are more, and the
// gate treats the cap as grande-demais.
const TETO_ARQUIVOS = 3000
const TETO_COMMITS = 250
const MAX_LINHAS = 50
const MINUTO = 60e3
const HORA = 60 * MINUTO
const SETE_DIAS = 7 * 24 * HORA
// A conformance run older than this does not brake (D-S9-19).
const IDADE_CONFORMIDADE = 8 * 24 * HORA
const ORDEM = 'ordem-do-owner'
const REVERT = 'revert'
const MERGE_MANUAL = 'merge:manual'
const DEPENDABOT = 'dependabot[bot]'
const ENDURECEM = new Set([MERGE_MANUAL, 'critico', 'seguranca'])
const QUALIDADE = '.prumo/qualidade'
// The end of the four warnings that do not hold the merge (D56): protegido, merge-manual, endurece and auto-fix.
const AVISO = 'the gate does not hold the merge (D56)'

// The standard's protected paths (section 2.4). The project's portao.json adds its own.
export const PROTEGIDOS = [
  '.github/**', '.claude/**', '**/CLAUDE.md', '**/REVIEW.md', 'CODEOWNERS', 'docs/CODEOWNERS', 'prumo/**',
  '**/.gitleaksignore', '**/.gitleaks.toml', '**/.semgrepignore', '**/osv-scanner.toml',
  '.prumo/qualidade/**', '**/verify-*/**',
]
// The manifests and the lockfiles: the deps regex of exemplos/github/workflows/ci.yml, copied as is.
export const DEPS = /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|deno\.lock|[^/]*requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|pdm\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|osv-scanner\.toml)$/
// The two that change the package registry.
const REGISTRO = /(^|\/)(\.npmrc|bunfig\.toml)$/
// The «CI passed» job in main's ci.yml: an indented name: line, with or without quotes and with a
// comment at the end.
export const SEM_CI = /^[ \t]+name:[ \t]*(["']?)CI passed\1[ \t]*(#.*)?\r?$/m

// The git-guard expressions, copies of hasVerification and hasCloses from the prumo's
// mods/git-guard/hooks/parse.ts: the project copies this file without the mods. The prumo's
// portao.test.mjs checks that the two versions agree.
export const hasVerification = (text) =>
  /^[ \t]{0,3}(#{1,6}[ \t].*(verifica[çc][ãa]o|verification)|(\*\*|__).*(verifica[çc][ãa]o|verification).*(\*\*|__))/im.test(text)
export const hasCloses = (text) =>
  /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)[ \t]*:?[ \t]+([\w.-]+\/[\w.-]+)?#\d+\b/i.test(text)

// The file with the globs of the verify-<app> map (the prumo's docs/designs/verificacao.md, section 10): the
// guard of code moved into the glob takes it out of the protected paths when the PR only adds, at the end of a
// page's list, the new file with the code taken from that page's files.
export const GLOBS_DO_MAPA = '**/verify-*/features/globs.json'
const GLOBS_DO_MAPA_RE = globRegex(GLOBS_DO_MAPA)
const MIN_MOVIDAS = 10
const MIN_CARACTERES = 10
// A PR that touches these paths never passes as the PR the lab brake lets through: the
// pull_request run runs the PR's own workflow and verification scripts (D-S9-23).
const FORA_DO_LAB = ['.github/**', '**/verify-*/**'].map(globRegex)

// The lines of a file's patch from the API, by hunk: the added ones, with their line on the head, and the
// removed ones, with their line on the base. The patch carries the context lines, which advance on both sides.
// freio.mjs receives it as an argument, to check the revert (docs/designs/freio.md, section 4).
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

// The non-trivial line (section 10, item 4): not empty, with at least 10 characters after
// normalization, not only punctuation, and not only an import or an export … from. The import and the export are
// read from the raw text, because normalizar strips the export at the start.
function naoTrivial(texto, trecho) {
  const cru = texto.trim()
  // The static import (not import() or import.meta), and the export … from or the end of a
  // multi-line import (} from '…'), which end in the module path.
  if (/^import\b(?!\s*[(.])/.test(cru) || /^(?:export\b|\})[^'"]*\bfrom\s*['"][^'"]*['"]\s*;?$/.test(cru)) return false
  return trecho.length >= MIN_CARACTERES && !/^[\p{P}\p{S}\s]*$/u.test(trecho)
}

// globs.json read as data: an object with paginas, each one a list of strings. Otherwise,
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

// The files renamed without changes, by the PR's diff (application/vnd.github.diff): the pairs, the previous name
// and the new one joined by \0, whose section has similarity index 100% and nothing that changes the content. Git
// writes the index line only when the blob changes, and a hunk or a binary marker also counts as a change. A
// line of a hunk starts with a space, a + or a -, so it never opens a section. A name that git puts
// in quotes does not match the API's and stays out.
export function renomeadosIguais(diff) {
  const iguais = new Set()
  let s = null
  const fechar = () => {
    if (s?.cem && !s.mudou && s.de != null && s.para != null) iguais.add(`${s.de}\0${s.para}`)
  }
  for (const l of diff.split('\n')) {
    if (l.startsWith('diff --git ')) {
      fechar()
      s = { cem: false, mudou: false, de: null, para: null }
    } else if (!s || s.mudou) continue
    else if (l === 'similarity index 100%') s.cem = true
    else if (l.startsWith('rename from ')) s.de = l.slice('rename from '.length)
    else if (l.startsWith('rename to ')) s.para = l.slice('rename to '.length)
    else if (/^(index |@@|--- |\+\+\+ |Binary files |GIT binary patch)/.test(l)) s.mudou = true
  }
  fechar()
  return iguais
}

// The code moved into the glob (section 10): releases the globs file when the head only adds, at the end
// of each page's list, the literal path of a file the PR creates, and at least half of that file's
// non-trivial lines, and at least 10, come from lines the PR took out of the files of the same page
// at the merge base. globsBase and globsHead are the texts of the two globs.json, the files are those of
// GET /pulls/{n}/files, with the patch, catraca is the catraca.mjs module (casarMovidas,
// normalizar and linguagem), and diff is the PR's diff, or null when the API did not send it (the 406). Returns
// { libera: true, linhas } with one glob-movido line per new file, or { libera: false, motivo } with the
// first item that failed.
export function globMovido({ globsBase, globsHead, arquivos, catraca, diff }) {
  const nao = (motivo) => ({ libera: false, motivo })
  const base = lerGlobs(globsBase)
  const head = lerGlobs(globsHead)
  if (!base) return nao('the merge base globs.json is not an object with paginas')
  if (!head) return nao('the head globs.json is not an object with paginas')
  const paginas = Object.keys(base.paginas).sort()
  if (paginas.join('\0') !== Object.keys(head.paginas).sort().join('\0')) return nao('the head pages are not those of the merge base')
  // Outside the added entries, the head is the merge base: the other keys too.
  const resto = (g) => JSON.stringify(Object.keys(g).filter((k) => k !== 'paginas').sort().map((k) => [k, g[k]]))
  if (resto(base) !== resto(head)) return nao('globs.json changes outside paginas')
  const novos = new Map()
  for (const p of paginas) {
    const antes = base.paginas[p]
    const depois = head.paginas[p]
    if (depois.length < antes.length || antes.some((g, i) => depois[i] !== g)) return nao(`the list of page ${p} does not start with the merge base list`)
    if (depois.length > antes.length) novos.set(p, depois.slice(antes.length))
  }
  if (!novos.size) return nao('no entry added at the end of a page')
  const porNome = new Map(arquivos.map((f) => [f.filename, f]))
  for (const [p, entradas] of novos) {
    for (const e of entradas) {
      if (/[*?]/.test(e)) return nao(`the entry ${e} of page ${p} has a wildcard`)
      if (entradas.indexOf(e) !== entradas.lastIndexOf(e)) return nao(`the entry ${e} of page ${p} repeats`)
      if (porNome.get(e)?.status !== 'added') return nao(`the entry ${e} of page ${p} is not a file the PR creates`)
    }
  }
  // The globs of each page on the head, which are those of the merge base plus the literal entries: an entry that
  // also matches another page makes the map invalid (section 4 of the plan, rule 4).
  const doHead = new Map(paginas.map((q) => [q, head.paginas[q].map(globRegex)]))
  for (const [p, entradas] of novos) {
    for (const e of entradas) {
      const outra = paginas.find((q) => q !== p && doHead.get(q).some((re) => re.test(e)))
      if (outra) return nao(`the entry ${e} of page ${p} also matches page ${outra}`)
    }
  }
  const { casarMovidas, normalizar, linguagem } = catraca
  const contam = (lista, arquivo) => lista.flatMap(({ linha, texto }) => {
    const trecho = normalizar(texto, linguagem(arquivo))
    return naoTrivial(texto, trecho) ? [{ metrica: 'linha', trecho, arquivo, linha }] : []
  })
  // A file renamed without changes comes from the API without a patch, with changes 0, and neither removes nor adds a
  // line. The API also gives changes 0 to a file it takes for binary, so the PR's diff confirms the
  // pair (renomeadosIguais), read only when such a file shows up. Apart from it, without the patch of a PR file
  // there is no way to check where the code went.
  let iguais
  const igual = (f) => (iguais ??= renomeadosIguais(diff ?? '')).has(`${f.previous_filename}\0${f.filename}`)
  const patchDe = (f) => (f.status === 'renamed' && f.changes === 0 && igual(f) ? '' : f.patch)
  const semPatchFora = arquivos.find((f) => f.status !== 'removed' && typeof patchDe(f) !== 'string')
  if (semPatchFora) return nao(`the patch of ${semPatchFora.filename} did not come in the API response`)
  // The name at the merge base: the previous name of a renamed one.
  const daBase = (f) => (f.status === 'renamed' ? f.previous_filename : f.filename)
  // The lines that count in each file, read once.
  const lidas = new Map()
  const linhasDe = (f) => {
    if (!lidas.has(f)) {
      const { acrescentadas, removidas } = linhasDoPatch(patchDe(f))
      lidas.set(f, { acrescentadas: contam(acrescentadas, f.filename), removidas: contam(removidas, daBase(f)) })
    }
    return lidas.get(f)
  }
  // Each page with entries: its files, by their name at the merge base, and the lines of its entries.
  const porPagina = new Map()
  for (const [p, entradas] of novos) {
    const res = base.paginas[p].map(globRegex)
    const daPagina = arquivos.filter((f) => f.status !== 'added' && res.some((re) => re.test(daBase(f))))
    const semPatch = daPagina.find((f) => typeof patchDe(f) !== 'string')
    if (semPatch) return nao(`the patch of ${semPatch.filename} did not come in the API response`)
    porPagina.set(p, { entradas, daPagina: new Set(daPagina), acrescentadas: entradas.flatMap((e) => linhasDe(porNome.get(e)).acrescentadas) })
  }
  // The lines the PR adds outside every page's entries: one reindented or moved within the same file, and one
  // that goes to another new file.
  const deEntrada = new Set([...novos.values()].flat())
  const foraDasEntradas = arquivos.filter((f) => f.status !== 'removed' && !deEntrada.has(f.filename)).flatMap((f) => linhasDe(f).acrescentadas)
  const linhas = []
  for (const [p, { entradas, daPagina, acrescentadas }] of porPagina) {
    const removidas = [...daPagina].flatMap((f) => linhasDe(f).removidas)
    // Another page's entry gives back only the lines that the removals of its page's files outside this page
    // do not pay. The boilerplate of two real extractions stays with each one, and a file of both pages does not
    // pay the two entries with a single removal.
    const outras = [...porPagina].filter(([q]) => q !== p).flatMap(([, o]) => casarMovidas(o.acrescentadas, [...o.daPagina].filter((f) => !daPagina.has(f)).flatMap((f) => linhasDe(f).removidas)).novas)
    // A removed line that the PR puts back into one of its files, other than this page's entries, did not leave for
    // them. Code copied into the entry does not count as moved.
    const tiradas = casarMovidas(removidas, [...foraDasEntradas, ...outras]).novas
    // One casarMovidas per page: each removed line pays for a single added line, among all the page's
    // new files.
    const { movidas } = casarMovidas(acrescentadas, tiradas)
    for (const e of entradas) {
      const m = acrescentadas.filter((a) => a.arquivo === e).length
      const n = movidas.filter((a) => a.arquivo === e).length
      if (n < MIN_MOVIDAS || 2 * n < m) return nao(`${e} → ${p}: ${n} of ${m} non-trivial lines moved, and the minimum is half and ${MIN_MOVIDAS}`)
      linhas.push(`glob-movido · ${e} → ${p} · ${n} of ${m} lines moved`)
    }
  }
  return { libera: true, linhas }
}

// portao.json: the keys kanban (a boolean) and protegidos (a list of globs), and no other.
export function lerConfig(texto) {
  const invalida = (motivo) => ({ ok: false, motivo, kanban: false, protegidos: [] })
  if (texto == null) return invalida('the file is missing')
  let c
  try {
    c = JSON.parse(texto)
  } catch {
    return invalida('it is not JSON')
  }
  if (!c || typeof c !== 'object' || Array.isArray(c)) return invalida('it is not an object')
  if (Object.keys(c).sort().join(',') !== 'kanban,protegidos') return invalida('the keys are kanban and protegidos, and no other')
  if (typeof c.kanban !== 'boolean') return invalida('kanban is neither true nor false')
  if (!Array.isArray(c.protegidos) || !c.protegidos.every(globValido)) return invalida('protegidos is not a list of globs with only **, * and ?')
  return { ok: true, kanban: c.kanban, protegidos: c.protegidos }
}

// PRUMO_DONOS, read as in producao.yml: the accounts separated by commas or spaces, ignoring
// case.
export const lerDonos = (texto) => new Set((texto ?? '').split(/[,\s]+/).filter(Boolean).map((d) => d.toLowerCase()))

// What is missing in the body: the «Verificação» (Verification); after its line, the «Residuais» (Residuals), the «Risco» (Risk)
// and the «Como desfazer» (Undo); in kanban, the Closes.
export function faltasDoCorpo(corpo, kanban) {
  const texto = corpo ?? ''
  const linhas = texto.split('\n')
  const i = linhas.findIndex((l) => hasVerification(l))
  const faltas = []
  if (i < 0) faltas.push('the «Verificação» or «Verification»')
  else {
    const resto = linhas.slice(i + 1).join('\n')
    if (!/residua/i.test(resto)) faltas.push('the «Residuais» or «Residuals»')
    if (!/\briscos?\b|\brisks?\b/i.test(resto)) faltas.push('the «Risco» or «Risk»')
    if (!/como desfazer|\bundo\b|rollback/i.test(resto)) faltas.push('the «Como desfazer» or «Undo»')
  }
  if (kanban && !hasCloses(texto)) faltas.push('the Closes')
  return faltas
}

const REGISTRO_RE = /^prumo-portao: pr=(\d+) patch=(\S+) base=(\S+) head=(\S+)$/
export const registro = ({ pr, patch, base, head }) => `prumo-portao: pr=${pr} patch=${patch} base=${base} head=${head}`

// The title is «<estado>: <the codes>», or just «verde».
function lerTitulo(titulo) {
  const m = /^(verde|em andamento|vermelho)(?:: (.+))?$/.exec(titulo ?? '')
  return m ? { estado: m[1], codigos: m[2] ? m[2].split(', ') : [] } : { estado: '', codigos: [] }
}

// An API failure: the error status, the call that did not respond or the unreadable body. It becomes the api
// guard, and not exit 1.
// The status is that of the response outside 2xx, which freio.mjs reads (the 404 of the workflow that does not exist).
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
    // Below the minimum quota, the gate stops reading (section 2.3). The writes go on.
    if (leitura && restante < COTA_MINIMA) throw new ErroCota(`the API quota is at ${restante}`)
    const url = caminho.startsWith('https://') ? caminho : `https://api.github.com${caminho}`
    const headers = { authorization: `Bearer ${env.GH_TOKEN}`, accept: aceita ?? 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
    if (corpo) headers['content-type'] = 'application/json'
    let r
    try {
      r = await fetch(url, { method: metodo, headers, body: corpo ? JSON.stringify(corpo) : undefined })
    } catch (e) {
      throw new ErroApi(`${metodo} ${semQuery(caminho)} did not respond (${e.message})`)
    }
    const sobra = r.headers.get('x-ratelimit-remaining')
    if (sobra != null && sobra !== '') restante = Number(sobra)
    return r
  }
  // The response body, which may arrive cut short or outside JSON.
  async function corpo(r, caminho, comoTexto = false) {
    try {
      return comoTexto ? await r.text() : await r.json()
    } catch {
      throw new ErroApi(`GET ${semQuery(caminho)} answered an unreadable body`)
    }
  }
  async function ler(caminho, aceita) {
    const r = await chamar('GET', caminho, { aceita })
    if (!r.ok) throw new ErroApi(`GET ${semQuery(caminho)} answered ${r.status}`, r.status)
    return r
  }
  async function json(caminho) {
    const c = await corpo(await ler(caminho), caminho)
    if (!c || typeof c !== 'object') throw new ErroApi(`GET ${semQuery(caminho)} answered a body out of format`)
    return c
  }
  // The raw text of a file, through the raw Accept, without the 1 MB limit of JSON.
  async function texto(caminho) {
    return corpo(await ler(caminho, 'application/vnd.github.raw+json'), caminho, true)
  }
  // All the pages, through the link rel="next". The field is the list's when the page is an object, like
  // check_runs.
  async function paginas(caminho, campo, teto = Infinity) {
    const itens = []
    let url = caminho
    while (url && itens.length < teto) {
      const r = await ler(url)
      const c = await corpo(r, caminho)
      const lista = campo ? c?.[campo] : c
      if (!Array.isArray(lista)) throw new ErroApi(`GET ${semQuery(caminho)} answered a body out of format`)
      itens.push(...lista)
      url = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get('link') ?? '')?.[1]
    }
    return itens
  }
  return { base, chamar, corpo, json, texto, paginas }
}

// The start of the patch (section 2.5), in the history of the PR's records ordered by started_at.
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

// The valid order (section 2.7): the label on the PR now, its most recent labeled event after the cutoff, by
// an account in PRUMO_DONOS. With the revert label, it is check 1 of the verified revert (D-S9-28).
function ordemValida(pr, timeline, donos, marco, label = ORDEM) {
  if (!pr.labels.some((l) => l.name === label)) return false
  const ev = timeline.filter((e) => e.event === 'labeled' && e.label?.name === label).at(-1)
  if (!ev) return false
  return donos.has((ev.actor?.login ?? '').toLowerCase()) && new Date(ev.created_at) > marco
}

// A null started_at is that of a check run that has not started yet: it is the most recent one.
const inicio = (r) => (r.started_at ? new Date(r.started_at).getTime() : Infinity)
const porInicio = (a, b) => inicio(a) - inicio(b) || 0
const cronologica = (eventos) => [...eventos].sort((a, b) => new Date(a.created_at) - new Date(b.created_at))

// regua is the map of the base's .prumo/qualidade/, from the file name to its text (the tightening proof).
// carregarCatraca imports catraca.mjs, which is optional, only in a PR that touches a globs file.
// carregarFreio imports freio.mjs, which is optional, once per run, except with PRUMO_FREIO at desligado
// (docs/designs/freio.md, section 7). Returns { publicar, candidatos, freioLab }: freioLab is the state
// of the lab smoke (vermelho, verde or sem-dados), which the Smoke de novo job of portao.yml reads.
export async function avaliar({ fetch, agora, patchId, env, config, ciYml, regua = {}, carregarCatraca = () => import('./catraca.mjs'), carregarFreio = () => import('./freio.mjs') }) {
  if (!env.PRUMO_CI_APP) throw new Error('PRUMO_CI_APP, the app slug of the token, is missing: without it, the gate does not recognize its own records')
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
    console.log(`::warning::the gate did not read the list of PRs: ${e.message}. The next run reads it again.`)
    return { publicar, candidatos: [], freioLab: 'sem-dados' }
  }

  // The automatic brake: the tip and the sources, read once, before the loop over the PRs.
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
  // The catraca.mjs module: undefined before the first import, null when the import fails, with the
  // reason in semCatraca.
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
      // When in doubt, it does not release: in progress, only with the api guard, in a POST that does not cancel the previous
      // one, because reading the head's check runs can fail too. The record carries the api guard and stays
      // out of the history (comecoDoPatch), so that a transient failure does not drop the owner's order.
      const motivo = leitura?.erro?.message ?? 'the API quota ran out before this PR'
      const travas = [{ codigo: 'api', alvo: `PR #${n}`, saida: `${motivo}: the next run reads it again`, vermelha: false }]
      await publicarRun({ n, head, patch: leitura?.patch ?? '-', travas, anteriores: null })
      continue
    }
    const { arquivos, diff, patch, timeline, commits, runs, mergeable, vermelhas, aperto } = leitura
    const travas = []
    const trava = (codigo, alvo, saida, vermelha = false) => travas.push({ codigo, alvo, saida, vermelha })

    const historico = [...runs.values()].flat().filter(nosso).map(lerRegistro).filter((r) => r && r.pr === n && !r.codigos.includes('api')).sort((a, b) => a.inicio - b.inicio)
    const comeco = comecoDoPatch(historico, patch, head, agora)

    // The red ones.
    if (semCi) trava('sem-ci', '.github/workflows/ci.yml', 'main does not have the «CI passed» job: the owner merges the PR that brings it through the web UI', true)
    const faltas = faltasDoCorpo(pr.body, cfg.kanban)
    if (faltas.length && pr.user?.login !== DEPENDABOT) trava('corpo', 'the PR body', `missing ${faltas.join(', ')}: edit the PR body`, true)
    const mesmos = porHead.get(head).filter((m) => m !== n)
    if (mesmos.length) trava('head-compartilhado', mesmos.map((m) => `PR #${m}`).join(', '), 'the same head in another open PR: a push to one of the two branches, or close the duplicate PR', true)

    // The warnings and the in-progress ones. Since D56, protegido, merge-manual, endurece and auto-fix are
    // warnings: lines of the text, in notas, that do not hold the merge, and the valid order removes them as before.
    // With the tightening proven, the ruler's files raise no warning; without it, the message cites the first
    // reason from compararRegua.
    const nomes = [...new Set(arquivos.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)))]
    let tocados = aperto?.aperto ? [] : nomes.filter((p) => DEPS.test(p) || REGISTRO.test(p) || globs.some((re) => re.test(p)))
    const motivo = aperto?.motivos[0] ? `. The PR does not only tighten the ruler: ${aperto.motivos[0]}` : ''
    // The code moved into the glob (section 10 of docs/designs/verificacao.md): only the filename of the released
    // globs file leaves the touched list. One that is not released carries the reason in its protegido warning.
    const notas = []
    const aviso = (codigo, alvo, saida) => notas.push(`aviso=${codigo} · ${alvo} · ${saida}`)
    const semGlobMovido = new Map()
    for (const f of arquivos.filter((f) => tocados.includes(f.filename) && GLOBS_DO_MAPA_RE.test(f.filename))) {
      const r = await provarGlobMovido(pr, f, arquivos, diff)
      if (r.libera) {
        tocados = tocados.filter((p) => p !== f.filename)
        notas.push(...r.linhas)
      } else semGlobMovido.set(f.filename, `. The code moved into the glob does not count: ${r.motivo}`)
    }
    const ordemDoPatch = ordemValida(pr, timeline, donos, comeco)
    if (tocados.length && !ordemDoPatch) for (const p of tocados) aviso('protegido', p, `protected path: ${AVISO}${motivo}${semGlobMovido.get(p) ?? ''}`)
    if (pr.labels.some((l) => l.name === MERGE_MANUAL) && !ordemDoPatch) aviso('merge-manual', MERGE_MANUAL, `the merge:manual label: ${AVISO}; where the git-guard applies, its rule E still asks the agent for the owner's order in the turn`)
    const remocao = timeline.filter((e) => e.event === 'unlabeled' && ENDURECEM.has(e.label?.name)).at(-1)
    if (remocao && !ordemValida(pr, timeline, donos, new Date(remocao.created_at))) aviso('endurece', remocao.label.name, `the ${remocao.label.name} label left the PR: ${AVISO}`)
    if (env.PRUMO_AUTOMERGE === 'pausado') trava('freio', 'PRUMO_AUTOMERGE', 'the manual brake is on (PRUMO_AUTOMERGE=pausado): the owner turns it off')
    const ciHead = (runs.get(head) ?? []).filter((r) => doActions(r) && r.name === 'CI passed').sort(porInicio).at(-1)
    await travasDoFreio({ pr, timeline, arquivos, comeco, ciHead, checkRuns: runs.get(head) ?? [], trava, notas })
    if (vermelhas >= 3) aviso('auto-fix', `${vermelhas} red runs`, `the Auto-fix stopped at the 3rd red run: ${AVISO}`)
    if (arquivos.length >= TETO_ARQUIVOS || commits.length >= TETO_COMMITS) trava('grande-demais', `${arquivos.length} files, ${commits.length} commits`, 'the PR reaches the API cap (3,000 files or 250 commits): split the PR')
    if (!cfg.ok) trava('config', '.prumo/qualidade/portao.json', `${cfg.motivo}: kanban: false and only the standard's list apply, until main has the portao.json fixed`)

    const estado = await publicarRun({ n, head, patch, travas, notas, anteriores: (runs.get(head) ?? []).filter(nosso) })
    // A cancelled one does not count, and the previous one with the same name applies: the gate's own pending job that
    // the concurrency replaces ends cancelled on the head of the event's PR.
    const ultimasPorNome = new Map()
    for (const r of (runs.get(head) ?? []).filter((r) => doActions(r) && r.conclusion !== 'cancelled').sort(porInicio)) ultimasPorNome.set(r.name, r)
    avaliados.push({
      pr: n, head, estado, criado: new Date(pr.created_at), armado: pr.auto_merge != null, mergeable,
      ciHead, vermelhoNoHead: [...ultimasPorNome.values()].some((r) => VERMELHAS_NO_HEAD.has(r.conclusion)),
      dataDoHead: new Date(commits.find((c) => c.sha === head)?.commit?.committer?.date ?? 0),
    })
  }
  // When in doubt, it does not update: a PR without a read may be an armed one that the wait would hold.
  const semLeitura = publicar.some((p) => p.travas.includes('api'))
  return { publicar, candidatos: semLeitura ? [] : candidatos(avaliados, agora), freioLab: freio.lab?.estado ?? 'sem-dados' }

  // The automatic brake (docs/designs/freio.md, sections 2 and 7): loads freio.mjs and reads the tip of
  // the default branch, the production source, the lab source and lines 1 and 4 of the conformance. The notes go to
  // each PR's summary, without repeats; the one about a workflow that does not exist goes only to the log, because it is the
  // project that did not copy the source. A read failure becomes the api guard on every PR (D-S9-11).
  async function lerFreio() {
    if (env.PRUMO_FREIO === 'desligado') return { notas: ['the automatic brake is off (PRUMO_FREIO=desligado)'] }
    let modulo
    try {
      modulo = await carregarFreio()
      const faltam = ['lerFonte', 'tagDoSmoke', 'conferirRevert', 'horaSp', 'runsDaMain', 'doJob', 'doSmoke', 'conferirVerificador'].filter((f) => typeof modulo[f] !== 'function')
      if (faltam.length) return { notas: [`the automatic brake is out: freio.mjs does not export ${faltam.join(', ')}`] }
    } catch (e) {
      const falta = e?.code === 'ERR_MODULE_NOT_FOUND' && /^Cannot find module '[^']*freio\.mjs'/.test(e.message)
      return { notas: [falta ? 'the automatic brake is not installed (freio.mjs is missing)' : `the automatic brake is out: freio.mjs did not load (${e?.message})`] }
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
      if (!ponta) throw new ErroApi(`GET ${api.base}/branches/${padrao} did not bring the tip commit`)
      const producao = await modulo.lerFonte({ api: apiFreio, repo, padrao, ponta, fonte: 'producao' })
      console.log(`The production smoke: ${producao.estado}.`)
      anotar(producao)
      const tag = producao.estado === 'vermelho' ? await lerTag(modulo, apiFreio, repo, producao.run) : null
      // The lab smoke (section 6): the red pages are those of the newest decided run.
      const decidirLab = modulo.doSmoke({ api: apiFreio, repo })
      const lab = await modulo.lerFonte({ api: apiFreio, repo, padrao, ponta, fonte: 'lab', decidir: decidirLab })
      console.log(`The lab smoke: ${lab.estado}.`)
      anotar(lab)
      const vermelhas = lab.estado === 'vermelho' ? await decidirLab.vermelhas(lab.run) : []
      const contexto = { modulo, apiFreio, repo, ponta, anotar }
      const linha1 = await lerLinha1({ ...contexto, lab })
      const linha4 = await lerLinha4(contexto)
      return { modulo, apiFreio, repo, ponta, producao, tag, lab, vermelhas, linha1, linha4, notas }
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      console.log(`::warning::the automatic brake did not read the sources: ${e.message}. The next run reads them again.`)
      return { erro: e, notas: [] }
    }
  }

  // Conformance line n on pause (section 7): its step red in the newest decided run,
  // started up to 8 days ago (D-S9-19). Returns the source, with the date of the run, or null.
  async function lerLinha({ modulo, apiFreio, repo, ponta, anotar, n }) {
    const linha = await modulo.lerFonte({ api: apiFreio, repo, padrao, ponta, fonte: 'conformidade', linha: n })
    console.log(`Conformance line ${n}: ${linha.estado}.`)
    anotar(linha)
    if (!linha.run) return null
    const data = modulo.horaSp(linha.run.run_started_at).slice(0, 5)
    if (agora - new Date(linha.run.run_started_at) > IDADE_CONFORMIDADE) {
      anotar({ notas: [`the conformance has not run since ${data}`] })
      return null
    }
    return linha.estado === 'vermelho' ? { ...linha, data } : null
  }

  // Line 1 (section 7): the pause lifts when the lab smoke decides green in a run started after the
  // conformance run (D-S9-31), by the current state of the lab. Without the lab source, it holds until the
  // next conformance run, the order or PRUMO_FREIO. Returns the start of the line's episode and the
  // date of the run, or null.
  async function lerLinha1({ lab, ...contexto }) {
    const linha = await lerLinha({ ...contexto, n: 1 })
    if (!linha) return null
    if (lab.estado === 'verde' && new Date(lab.run.run_started_at) > new Date(linha.run.run_started_at)) {
      console.log('Line 1 lifts: the lab smoke decided green after the conformance run.')
      return null
    }
    return { inicio: linha.inicio, data: linha.data }
  }

  // Line 4 (section 7): brakes with the tip's «CI passed» red or undecided (D-S9-31). Returns the
  // start of the line's episode and the date of the run, or null.
  async function lerLinha4(contexto) {
    const linha = await lerLinha({ ...contexto, n: 4 })
    if (!linha) return null
    const { modulo, apiFreio, repo, ponta } = contexto
    const ci = await ciDaPonta(modulo, apiFreio, repo, ponta)
    console.log(`The «CI passed» of the tip: ${ci ?? 'no decision'}.`)
    return ci === 'verde' ? null : { inicio: linha.inicio, data: linha.data }
  }

  // The tip's «CI passed»: the verdict of the newest ci.yml run on its push that decides, or null.
  async function ciDaPonta(modulo, apiFreio, repo, ponta) {
    const runs = await modulo.runsDaMain({ api: apiFreio, repo, padrao, fonte: 'ci', headSha: ponta })
    const decidir = modulo.doJob({ api: apiFreio, repo, job: modulo.FONTES.ci.job, passo: null })
    for (const r of runs ?? []) {
      const v = await decidir(r)
      if (v) return v
    }
    return null
  }

  // The tag of the release the smoke checked only appears in the message: a read that fails falls back to «the last
  // release», without the api guard, so as not to close the brake's ways out (the revert and the order).
  async function lerTag(modulo, apiFreio, repo, run) {
    try {
      return await modulo.tagDoSmoke({ api: apiFreio, repo, run })
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      console.log(`::warning::the gate did not read the release of the production smoke: ${e.message}`)
      return null
    }
  }

  // The automatic brake guards of this run, the same on every PR: one per red source and, in the
  // conformance, one per paused line, with the start of its episode, which the valid order uses as the
  // cutoff. The order is that of the table in section 7: production, line 1, line 4 and the lab.
  function travasAutomaticas() {
    const { horaSp } = freio.modulo
    const automaticas = []
    if (freio.producao.estado === 'vermelho') {
      const hora = horaSp(freio.producao.inicio)
      const release = freio.tag ?? 'the last release'
      automaticas.push({
        codigo: 'freio-producao', alvo: `/health of ${release}`, inicio: new Date(freio.producao.inicio),
        saida: `the production smoke is red on ${release} since ${hora}. What passes: the verified revert and the ordem-do-owner added after ${hora}. The brake lifts when /health turns green again`,
      })
    }
    if (freio.linha1) {
      const hora = horaSp(freio.linha1.inicio)
      automaticas.push({
        codigo: 'freio-conformidade', alvo: 'line 1 (falha-no-lab)', inicio: new Date(freio.linha1.inicio),
        saida: `the conformance of ${freio.linha1.data} paused line 1; the run summary has the numbers. What passes: the verified revert and the ordem-do-owner added after ${hora}. The brake lifts with the lab smoke green, or on the next conformance run`,
      })
    }
    if (freio.linha4) {
      const hora = horaSp(freio.linha4.inicio)
      automaticas.push({
        codigo: 'freio-conformidade', alvo: 'line 4 (testes-na-main)', inicio: new Date(freio.linha4.inicio), deixaVerdes: true,
        saida: `the conformance of ${freio.linha4.data} paused line 4, and the tip of main is red. What passes: the verified revert, the PR that turns the main tests green and the ordem-do-owner added after ${hora}. The brake lifts with the tip green`,
      })
    }
    if (freio.lab.estado === 'vermelho') {
      const hora = horaSp(freio.lab.inicio)
      automaticas.push({
        codigo: 'freio-lab', alvo: `prumo/smoke at ${freio.lab.run.head_sha.slice(0, 7)}`, inicio: new Date(freio.lab.inicio), deixaPassar: true,
        saida: `the lab smoke is red on the pages ${freio.vermelhas.join(', ')} since ${hora}. What passes: the verified revert, the PR whose prumo/verificador turns those pages green, and the ordem-do-owner added after ${hora}`,
      })
    }
    return automaticas
  }

  // The brake guards of a PR (section 7), after the manual brake: the failure to read the
  // sources, freio-producao, freio-conformidade of lines 1 and 4, freio-lab, the verified revert,
  // which removes the automatic brake guards, the valid order, which removes only the guard of its source, with the
  // cutoff at the newer of the start of the patch and the start of the episode (D-S9-2), the PR that turns the
  // main tests green, only on the line 4 guard, and the PR the brake lets through, only on freio-lab. The manual
  // brake is lifted by none of them (D-S9-3).
  async function travasDoFreio({ pr, timeline, arquivos, comeco, ciHead, checkRuns, trava, notas }) {
    if (freio.erro) trava('api', 'the automatic brake', `the brake did not read the sources (${freio.erro.message}): the next run reads them again`)
    if (!freio.modulo) return
    const automaticas = travasAutomaticas()
    if (!automaticas.length) return
    let revert = null
    if (pr.labels.some((l) => l.name === REVERT)) {
      if (!ordemValida(pr, timeline, donos, comeco, REVERT)) revert = { ok: false, motivo: 'the revert label was not added by an owner after the last push that changed the patch' }
      else {
        try {
          revert = await freio.modulo.conferirRevert({ api: freio.apiFreio, repo: freio.repo, ponta: freio.ponta, corpo: pr.body, arquivosPr: arquivos, linhasDoPatch })
        } catch (e) {
          if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
          trava('api', `PR #${pr.number}`, `the revert was not checked (${e.message}): the next run reads it again`)
        }
      }
    }
    if (revert?.ok) {
      notas.push(`verified revert of ${revert.sha.slice(0, 7)} (#${revert.alvo}): the undone lines match; the position in the file is not checked`)
      return
    }
    for (const t of automaticas) {
      if (ordemValida(pr, timeline, donos, new Date(Math.max(comeco, t.inicio)))) continue
      if (t.deixaVerdes && (await deixaVerdesOsTestes({ pr, ciHead, trava, notas }))) continue
      if (t.deixaPassar && (await deixaPassarOLab({ pr, arquivos, checkRuns, trava, notas }))) continue
      trava(t.codigo, t.alvo, `${t.saida}${revert ? `. The revert does not pass: ${revert.motivo}` : ''}`)
    }
  }

  // The PR the lab brake lets through (section 6): no file of the PR, by either name, in
  // .github/** or in a **/verify-*/** (D-S9-23), without the API, and checks 1 to 4 of conferirVerificador
  // in freio.mjs, over the head's check runs already read. The reason it does not pass goes to the log; the failure of
  // a read becomes the PR's api guard.
  async function deixaPassarOLab({ pr, arquivos, checkRuns, trava, notas }) {
    const n = pr.number
    const fora = arquivos.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)).find((p) => FORA_DO_LAB.some((re) => re.test(p)))
    if (fora) {
      console.log(`PR #${n}: the lab brake does not let it through: the PR touches ${fora} (D-S9-23).`)
      return false
    }
    const sha = freio.lab.run.head_sha
    let r
    try {
      r = await freio.modulo.conferirVerificador({ api: freio.apiFreio, repo: freio.repo, head: pr.head.sha, checkRuns, sha, paginas: freio.vermelhas })
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      trava('api', `PR #${n}`, `the prumo/verificador of the head was not checked (${e.message}): the next run reads it again`)
      return false
    }
    if (!r.ok) {
      console.log(`PR #${n}: the lab brake does not let it through: ${r.motivo}.`)
      return false
    }
    notas.push(`the PR passes the lab brake: the prumo/verificador of the head turns green the pages ${freio.vermelhas.join(', ')}, red in the smoke at ${sha.slice(0, 7)}`)
    return true
  }

  // The PR that turns the main tests green (section 7): the newest «CI passed» of the head is success, and the
  // head is ahead of the tip (behind_by 0). A failure of the compare becomes the PR's api guard.
  async function deixaVerdesOsTestes({ pr, ciHead, trava, notas }) {
    if (ciHead?.conclusion !== 'success') return false
    let c
    try {
      c = await api.json(`${api.base}/compare/${freio.ponta}...${pr.head.sha}`)
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      trava('api', `PR #${pr.number}`, `the head was not compared with the tip of main (${e.message}): the next run reads it again`)
      return false
    }
    if (c.behind_by !== 0) return false
    notas.push(`the PR turns the main tests green: the «CI passed» of the head is green, and the head is ahead of the tip ${freio.ponta.slice(0, 7)}`)
    return true
  }

  async function lerPr(pr) {
    const n = pr.number
    // The diff stays null when the API does not send it (the 406): the code moved into the glob then confirms no rename.
    const leitura = { patch: '-', diff: null }
    leitura.arquivos = await api.paginas(`${api.base}/pulls/${n}/files?per_page=100`, null, TETO_ARQUIVOS)
    const caminhoDiff = `${api.base}/pulls/${n}`
    const r = await api.chamar('GET', caminhoDiff, { aceita: 'application/vnd.github.diff' })
    if (r.status !== 406) {
      if (!r.ok) throw new ErroApi(`GET ${caminhoDiff} (the diff) answered ${r.status}`)
      const diff = await api.corpo(r, caminhoDiff, true)
      leitura.diff = diff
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

  // The tightening proof (docs/designs/catraca.md, section 13): when every file of the PR, by both
  // names, is in .prumo/qualidade/ and PRUMO_APERTO is not desligado, compares the base's ruler with
  // the PR's, which is the base's with its changes, read at the tip of the PR. Otherwise, null.
  async function provarAperto(pr, arquivos) {
    // Only a file directly in the folder is proven: one in a subfolder is not part of the ruler, and listar does not see it.
    const dentro = (p) => p.startsWith(`${QUALIDADE}/`) && !p.slice(QUALIDADE.length + 1).includes('/')
    if (env.PRUMO_APERTO === 'desligado' || !arquivos.every((f) => dentro(f.filename) && (!f.previous_filename || dentro(f.previous_filename)))) return null
    const nome = (p) => p.slice(QUALIDADE.length + 1)
    // The maps without a prototype: the name comes from the PR author, and a __proto__ cannot vanish in the assignment.
    const daBase = Object.assign(Object.create(null), regua)
    const doPr = Object.assign(Object.create(null), regua)
    for (const f of arquivos) {
      const saiu = f.status === 'removed' ? f.filename : f.status === 'renamed' ? f.previous_filename : null
      if (saiu == null) continue
      // What leaves and the base's ruler does not have is not proven.
      if (!Object.hasOwn(doPr, nome(saiu))) return null
      delete doPr[nome(saiu)]
    }
    for (const f of arquivos.filter((f) => f.status !== 'removed')) {
      const caminho = f.filename.split('/').map(encodeURIComponent).join('/')
      doPr[nome(f.filename)] = await api.texto(`${api.base}/contents/${caminho}?ref=${pr.head.sha}`)
    }
    return compararRegua(daBase, doPr)
  }

  // The read for the code moved into the glob: the status, catraca.mjs, the merge base through the compare and the two
  // globs.json, as data. A read that fails leaves the file protected, without the api guard.
  async function provarGlobMovido(pr, f, arquivos, diff) {
    if (f.status === 'removed' || f.status === 'renamed') return { libera: false, motivo: `the globs file was ${f.status === 'removed' ? 'deleted' : 'renamed'}` }
    if (catraca === undefined) {
      try {
        catraca = await carregarCatraca()
        const faltam = ['casarMovidas', 'normalizar', 'linguagem'].filter((f) => typeof catraca[f] !== 'function')
        if (faltam.length) [catraca, semCatraca] = [null, `catraca.mjs does not export ${faltam.join(', ')}`]
      } catch (e) {
        catraca = null
        semCatraca = e?.code === 'ERR_MODULE_NOT_FOUND' && /^Cannot find module '[^']*catraca\.mjs'/.test(e.message) ? 'no catraca.mjs' : `catraca.mjs did not load (${e?.message})`
      }
    }
    if (!catraca) return { libera: false, motivo: semCatraca }
    let globsBase, globsHead
    try {
      const mergeBase = (await api.json(`${api.base}/compare/${pr.base.sha}...${pr.head.sha}`)).merge_base_commit?.sha
      if (!mergeBase) throw new ErroApi('the compare did not bring the merge_base_commit')
      const caminho = f.filename.split('/').map(encodeURIComponent).join('/')
      globsBase = await api.texto(`${api.base}/contents/${caminho}?ref=${mergeBase}`)
      globsHead = await api.texto(`${api.base}/contents/${caminho}?ref=${pr.head.sha}`)
    } catch (e) {
      if (!(e instanceof ErroApi || e instanceof ErroCota)) throw e
      return { libera: false, motivo: `the read failed (${e.message})` }
    }
    return globMovido({ globsBase, globsHead, arquivos, catraca, diff })
  }

  // The Auto-fix cap (section 2.4): the red Auto-fix runs after the cap's cutoff, without those of
  // a cancelled check suite.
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

  // The publication (section 2.6). Returns the state.
  // The notes are the lines that do not hold the merge: the glob-movido lines, the warnings (D56) and the brake
  // notes. They never enter the state, the codes or the title, and come after the guards in the text. The cap of
  // MAX_LINHAS lines covers the whole text.
  async function publicarRun({ n, head, patch, travas, notas = [], anteriores }) {
    const estado = travas.some((t) => t.vermelha) ? 'vermelho' : travas.length ? 'em andamento' : 'verde'
    const codigos = [...new Set(travas.map((t) => t.codigo))]
    const avisos = [...new Set(notas.map((l) => /^aviso=(\S+) · /.exec(l)?.[1]).filter(Boolean))]
    const titulo = codigos.length ? `${estado}: ${codigos.join(', ')}` : 'verde'
    const reg = registro({ pr: n, patch, base: baseSha, head })
    const linhas = [...travas.map((t) => `trava=${t.codigo} · ${t.alvo} · ${t.saida}`), ...notas]
    const text = linhas.slice(0, MAX_LINHAS).join('\n') + (linhas.length > MAX_LINHAS ? `\n… and ${linhas.length - MAX_LINHAS} more lines` : '')
    const comAviso = linhas.slice(0, MAX_LINHAS).some((l) => l.startsWith('aviso='))
    const summary = `${reg}\n\n${codigos.length ? 'The guards are in the text, one per line.' : 'No guard applies.'}` +
      (comAviso ? ' The warnings (D56) are in the text and do not hold the merge.' : '') +
      (freio.notas.length ? `\n\n${freio.notas.join('\n')}` : '')
    const output = text ? { title: titulo, summary, text } : { title: titulo, summary }
    const fim = estado === 'verde' ? { status: 'completed', conclusion: 'success', completed_at: agora.toISOString() }
      : estado === 'vermelho' ? { status: 'completed', conclusion: 'failure', completed_at: agora.toISOString() }
        : { status: 'in_progress' }
    const meus = (anteriores ?? []).map((r) => ({ run: r, reg: lerRegistro(r) })).filter((x) => x.reg && x.reg.pr === n).sort((a, b) => a.reg.inicio - b.reg.inicio)
    const ultimo = meus.at(-1)
    // A PATCH without text may leave the old text on GitHub, so the run whose text empties (the last warning
    // or note left) gets a new check run.
    const novo = anteriores == null || !ultimo || ultimo.reg.estado !== estado || ultimo.reg.codigos.join(',') !== codigos.join(',') ||
      ultimo.reg.patch !== patch || ultimo.reg.base !== baseSha || agora - ultimo.reg.inicio > SETE_DIAS ||
      (!text && (ultimo.run.output?.text ?? '') !== '')
    if (novo) {
      for (const { run } of meus) {
        if (run.status === 'completed') continue
        await escrever('PATCH', `${api.base}/check-runs/${run.id}`, { status: 'completed', conclusion: 'cancelled', completed_at: agora.toISOString() })
      }
      await escrever('POST', `${api.base}/check-runs`, { name: NOME, head_sha: head, started_at: agora.toISOString(), ...fim, output })
    } else if (ultimo.run.output?.title !== titulo || ultimo.run.output?.summary !== summary || (ultimo.run.output?.text ?? '') !== text) {
      await escrever('PATCH', `${api.base}/check-runs/${ultimo.run.id}`, { output })
    }
    publicar.push({ pr: n, head, estado, travas: codigos, avisos, novo })
    console.log(`PR #${n}: ${titulo}${novo ? '' : ' (the same check run)'}`)
    return estado
  }

  async function escrever(metodo, caminho, corpo) {
    try {
      const r = await api.chamar(metodo, caminho, { corpo, leitura: false })
      if (!r.ok) console.log(`::warning::${metodo} ${caminho} answered ${r.status}`)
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

// The updater's candidates (section 2.8): the armed ones behind main, with the gate green and no
// 15368 check red on the head (not counting a cancelled one), from oldest to newest. The list comes out empty while an
// armed one up to date with main waits for CI (less than 1 hour) or has just turned green (less than 10 min).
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

// The updater: one update per run, the first candidate that GitHub accepts.
export async function atualizar({ fetch, env, candidatos }) {
  const api = cliente({ fetch, env })
  for (const { pr, head } of candidatos) {
    let r
    try {
      r = await api.chamar('PUT', `${api.base}/pulls/${pr}/update-branch`, { corpo: { expected_head_sha: head }, leitura: false })
    } catch (e) {
      if (!(e instanceof ErroApi)) throw e
      console.log(`::warning::${e.message}. Moving on to the next one.`)
      continue
    }
    if (r.ok) {
      console.log(`PR #${pr} was updated with the default branch.`)
      return pr
    }
    const motivo = (await r.json().catch(() => ({}))).message ?? ''
    console.log(`::warning::GitHub refused to update PR #${pr} (${r.status}${motivo ? `: ${motivo}` : ''}). Moving on to the next one.`)
  }
  return null
}

// The command line: binds the functions to the global fetch, the clock, git patch-id and the files
// of the checkout. listar(pasta) returns the names of the folder's files, without the subfolders, or [] without
// the folder, and builds the base's ruler. avaliar writes candidatos and freio_lab on every exit, at the least
// as [] and sem-dados.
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
      console.error(`::error::the gate failed: ${e.stack ?? e}`)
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
      console.error(`::error::the updater failed: ${e.stack ?? e}`)
      return 1
    }
  }
  console.error('usage: node portao.mjs avaliar | atualizar')
  return 2
}

export const gitPatchId = (diff) =>
  execFileSync('git', ['patch-id', '--verbatim'], { input: diff, encoding: 'utf8', maxBuffer: 1 << 30 }).split(' ')[0]

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  rodar(process.argv[2], {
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
  }).then((codigo) => {
    process.exitCode = codigo
  })
}
