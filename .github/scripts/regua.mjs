// The ruler of the prumo's ratchet: the docs/designs/catraca.md of guedesdiogo/prumo, sections 2, 10 and 13.
// Copy it to .github/scripts/regua.mjs, with the ratchet or with the gate. Only with the Node modules and
// without side effects on import, because the gate runs it without npm ci.
//
// The maps the functions receive go from the file name in .prumo/qualidade/ (catraca.json,
// coverage-floor.json, excecoes, portao.json) to its text.

export const PASTA = '.prumo/qualidade'
export const MODOS = ['desligada', 'aviso', 'erro']
export const METRICAS = [
  'supressao', 'any', 'catch-vazio', 'teste-pulado', 'testes', 'comentario',
  'funcao-complexidade', 'funcao-tamanho', 'funcao-parametros', 'config', 'config-opaca', 'cobertura', 'codigo-morto',
]
export const METRICAS_DE_FUNCAO = ['funcao-complexidade', 'funcao-tamanho', 'funcao-parametros']
const LISTAS = ['excluir', 'naoProduto', 'arquivosDeTeste', 'apiPublica', 'hostsProprios', 'configs', 'configsOpacas']
const LISTAS_DE_GLOB = ['excluir', 'naoProduto', 'arquivosDeTeste', 'configs', 'configsOpacas']
const CHAVES_DA_CATRACA = ['versao', ...LISTAS, 'tsconfigReferencia', 'metricas']
export const CAMPOS_DO_PISO = ['lines', 'statements', 'functions', 'branches']
// The exception does not apply to cobertura, which only goes down through the floor, nor to dead code (section 10).
export const REGRAS_DA_EXCECAO = METRICAS.filter((m) => m !== 'cobertura' && m !== 'codigo-morto')
export const SEPARADOR = ' · '
export const VALIDADE_MAXIMA = 90
const DATA = /^\d{4}-\d{2}-\d{2}$/

// A portao.json glob: ** is a whole segment (any number of folders), * is any
// text without / and ? is one character without /. No other syntax.
export function globValido(glob) {
  if (typeof glob !== 'string' || glob === '' || /[[\]{}()!\\]/.test(glob)) return false
  return glob.split('/').every((s) => s === '**' || !s.includes('**'))
}

// The glob as an object with a RegExp's test(caminho), which is all the callers use: the name stays for the copies
// in the projects and for the exports prumo-garden requires. ** also matches the folders that start with a dot,
// which Node's path.matchesGlob leaves out. regua.test.mjs pins what each glob matches.
export function globRegex(glob) {
  const partes = glob
    .split('/')
    .filter((s, i, todas) => !(s === '**' && todas[i - 1] === '**'))
    .map((s) => (s === '**' ? s : s.replace(/\*+/g, '*')))
  return { partes, test: (caminho) => casarPartes(partes, caminho.split('/')) }
}

// Dynamic programming from the last part to the first: depois[j] says whether the parts after this one match the
// segments from j on. The work grows with |glob|·|path|, without going back like the regex did.
export function casarPartes(partes, segmentos, passos = { n: 0 }) {
  const m = segmentos.length
  let depois = new Uint8Array(m + 1)
  depois[m] = 1
  for (let i = partes.length - 1; i >= 0; i--) {
    const parte = partes[i]
    const ultima = i === partes.length - 1
    const agora = new Uint8Array(m + 1)
    let algum = 0
    for (let j = m; j >= 0; j--) {
      passos.n++
      if (parte !== '**') agora[j] = j < m && depois[j + 1] && casarSegmento(parte, segmentos[j], passos)
      else if (!ultima) agora[j] = algum ||= depois[j]
      else agora[j] = j < m && (j < m - 1 || segmentos[j] !== '')
    }
    depois = agora
  }
  return depois[0] === 1
}

// Greedy: a mismatch goes back only to the last *, one character further on.
function casarSegmento(parte, segmento, passos) {
  let i = 0
  let j = 0
  let estrela = -1
  let marca = 0
  while (j < segmento.length) {
    passos.n++
    if (parte[i] === '*') {
      estrela = i++
      marca = j
    } else if (i < parte.length && (parte[i] === '?' || parte[i] === segmento[j])) {
      i++
      j++
    } else if (estrela >= 0) {
      i = estrela + 1
      j = ++marca
    } else return false
  }
  while (parte[i] === '*') i++
  return i === parte.length
}

export const modoDe = (valor) => (typeof valor === 'string' ? valor : valor?.modo)

const objeto = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
const textoNaoVazio = (v) => typeof v === 'string' && v !== ''

// catraca.json: returns the problem, or null when it is in the format.
export function problemaDaCatraca(c) {
  if (!objeto(c)) return 'it is not an object'
  const sobra = Object.keys(c).filter((k) => !CHAVES_DA_CATRACA.includes(k))
  if (sobra.length) return `the key ${sobra[0]} is unknown`
  const falta = CHAVES_DA_CATRACA.filter((k) => !(k in c))
  if (falta.length) return `the key ${falta[0]} is missing`
  if (c.versao !== 1) return 'versao is not 1'
  for (const k of LISTAS) {
    if (!Array.isArray(c[k]) || !c[k].every(textoNaoVazio)) return `${k} is not a list of strings`
  }
  for (const k of LISTAS_DE_GLOB) {
    const ruim = c[k].find((g) => !globValido(g))
    if (ruim !== undefined) return `${k} has the glob ${ruim}, outside the syntax of **, * and ?`
  }
  const ruim = c.arquivosDeTeste.find((g) => !c.naoProduto.includes(g))
  if (ruim !== undefined) return `the item ${ruim} of arquivosDeTeste is not in naoProduto`
  const host = c.hostsProprios.find((h) => /\s|:\/\//.test(h))
  if (host !== undefined) return `the item ${host} of hostsProprios is neither a host nor a host with the start of a path`
  if (c.tsconfigReferencia !== null && !textoNaoVazio(c.tsconfigReferencia)) return 'tsconfigReferencia is neither a path nor null'
  if (!objeto(c.metricas)) return 'metricas is not an object'
  const sobraM = Object.keys(c.metricas).filter((m) => !METRICAS.includes(m))
  if (sobraM.length) return `the metric ${sobraM[0]} is unknown`
  const faltaM = METRICAS.filter((m) => !(m in c.metricas))
  if (faltaM.length) return `the metric ${faltaM[0]} is missing`
  for (const m of METRICAS) {
    const v = c.metricas[m]
    if (METRICAS_DE_FUNCAO.includes(m)) {
      if (!objeto(v) || Object.keys(v).sort().join(',') !== 'limite,modo') return `the metric ${m} is not an object with modo and limite`
      if (!MODOS.includes(v.modo)) return `the modo of the metric ${m} is not desligada, aviso or erro`
      if (!Number.isInteger(v.limite) || v.limite <= 0) return `the limite of the metric ${m} is not an integer greater than zero`
    } else if (!MODOS.includes(v)) return `the modo of the metric ${m} is not desligada, aviso or erro`
  }
  if (c.metricas['codigo-morto'] !== 'desligada') return 'the metric codigo-morto only accepts desligada'
  return null
}

// coverage-floor.json: returns the problem, or null.
export function problemaDoPiso(p) {
  if (!objeto(p)) return 'it is not an object'
  if (Object.keys(p).sort().join(',') !== 'pacotes,tolerancia') return 'the keys are tolerancia and pacotes, and no other'
  if (typeof p.tolerancia !== 'number' || !(p.tolerancia >= 0 && p.tolerancia <= 5)) return 'tolerancia is not a number from 0 to 5'
  if (!objeto(p.pacotes)) return 'pacotes is not an object'
  for (const [pacote, campos] of Object.entries(p.pacotes)) {
    if (pacote === '' || pacote.startsWith('/') || pacote.endsWith('/')) return `the package ${pacote} is not the path of a repo directory`
    if (!objeto(campos)) return `the package ${pacote} is not an object`
    for (const [campo, valor] of Object.entries(campos)) {
      if (!CAMPOS_DO_PISO.includes(campo)) return `the field ${campo} of the package ${pacote} is unknown`
      if (typeof valor !== 'number' || !(valor >= 0 && valor <= 100)) return `${campo} of the package ${pacote} is not a number from 0 to 100`
    }
  }
  return null
}

export const diasEntre = (de, ate) => Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 864e5)
const dataValida = (d) => DATA.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d

export const linhasDeExcecao = (texto) =>
  (texto ?? '').split('\n').map((l, i) => ({ texto: l.replace(/\r$/, ''), linha: i + 1 })).filter((l) => l.texto.trim() !== '' && !l.texto.trim().startsWith('#'))

// A line of excecoes: the exception, or the problem.
export function lerExcecao(texto, hoje) {
  const campos = texto.trim().split(SEPARADOR)
  if (campos.length !== 5) return { problema: `the line has ${campos.length} fields, and not the 5 of regra · arquivo · trecho · motivo · validade` }
  const [regra, arquivo, trecho, motivo, validade] = campos.map((c) => c.trim())
  if (!REGRAS_DA_EXCECAO.includes(regra)) return { problema: `the rule ${regra} does not accept an exception` }
  if (arquivo === '' || arquivo.includes('*')) return { problema: 'the arquivo is not an exact path' }
  if (trecho === '') return { problema: 'the trecho is missing' }
  if (regra === 'testes' && !/^\d+$/.test(trecho)) return { problema: 'the trecho of testes is not the number of declarations' }
  if (regra === 'config-opaca' && trecho !== '-') return { problema: 'the trecho of config-opaca is -' }
  if (motivo === '') return { problema: 'the motivo is missing' }
  if (!dataValida(validade)) return { problema: `the validade ${validade} is not a YYYY-MM-DD date` }
  if (diasEntre(hoje, validade) > VALIDADE_MAXIMA) return { problema: `the validade ${validade} is more than ${VALIDADE_MAXIMA} days after ${hoje}` }
  return { excecao: { regra, arquivo, trecho, motivo, validade } }
}

// The ruler (sections 2 and 10): the map and today's date in São Paulo. The ruler exists when there is
// catraca.json; coverage-floor.json is required with it, and excecoes is optional.
export function lerRegua(arquivos, hoje) {
  const erros = []
  const json = (nome) => {
    const texto = arquivos[nome]
    if (texto == null) {
      erros.push(`${PASTA}/${nome}: the file is missing`)
      return null
    }
    try {
      return JSON.parse(texto)
    } catch (e) {
      erros.push(`${PASTA}/${nome}: it is not JSON (${e.message})`)
      return null
    }
  }
  const catraca = json('catraca.json')
  if (catraca != null) {
    const p = problemaDaCatraca(catraca)
    if (p) erros.push(`${PASTA}/catraca.json: ${p}`)
  }
  const piso = json('coverage-floor.json')
  if (piso != null) {
    const p = problemaDoPiso(piso)
    if (p) erros.push(`${PASTA}/coverage-floor.json: ${p}`)
  }
  const excecoes = []
  for (const { texto, linha } of linhasDeExcecao(arquivos.excecoes)) {
    const r = lerExcecao(texto, hoje)
    if (r.problema) erros.push(`${PASTA}/excecoes:${linha}: ${r.problema}`)
    else excecoes.push({ ...r.excecao, linha })
  }
  return erros.length ? { ok: false, erros } : { ok: true, catraca, piso, excecoes }
}

// The tightening proof (section 13): returns { aperto, motivos }. Each reason is «<file> · <key> ·
// <sense>», with the ones that do not tighten first.
const ORDEM_DO_MODO = { desligada: 0, aviso: 1, erro: 2 }
const iguais = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function compararRegua(base, head) {
  const motivos = []
  const motivo = (nome, chave, aperta, sentido) => motivos.push({ aperta, texto: `${PASTA}/${nome} · ${chave} · ${sentido}` })
  const nomes = [...new Set([...Object.keys(base), ...Object.keys(head)])].sort()
  for (const nome of nomes) {
    const b = base[nome]
    const h = head[nome]
    if (b === h) continue
    if (b == null || h == null) {
      if (nome === 'excecoes' && h == null) motivo(nome, '-', true, 'tightens (the file is deleted)')
      else motivo(nome, '-', false, h == null ? 'loosens (the file is deleted)' : 'loosens (a new file)')
      continue
    }
    if (nome === 'catraca.json') compararCatraca(b, h, motivo)
    else if (nome === 'coverage-floor.json') compararPiso(b, h, motivo)
    else if (nome === 'excecoes') compararExcecoes(b, h, motivo)
    else if (nome === 'portao.json') motivo(nome, '-', false, 'not provable (it governs the gate)')
    else motivo(nome, '-', false, 'not provable (the file is not part of the ruler)')
  }
  motivos.sort((x, y) => Number(x.aperta) - Number(y.aperta))
  return { aperto: motivos.length > 0 && motivos.every((m) => m.aperta), motivos: motivos.map((m) => m.texto) }
}

function lerJson(texto, problema) {
  try {
    const v = JSON.parse(texto)
    return problema(v) ? null : v
  } catch {
    return null
  }
}

function compararCatraca(textoBase, textoHead, motivo) {
  const nome = 'catraca.json'
  const b = lerJson(textoBase, problemaDaCatraca)
  const h = lerJson(textoHead, problemaDaCatraca)
  if (!b || !h) return motivo(nome, '-', false, 'not provable (a text that does not read, or an unknown key)')
  for (const k of ['versao', ...LISTAS, 'tsconfigReferencia']) {
    if (!iguais(b[k], h[k])) motivo(nome, k, false, 'not provable (any change)')
  }
  for (const m of METRICAS) {
    const mb = modoDe(b.metricas[m])
    const mh = modoDe(h.metricas[m])
    if (mb !== mh) {
      const aperta = ORDEM_DO_MODO[mh] > ORDEM_DO_MODO[mb]
      motivo(nome, `metricas.${m}`, aperta, `${aperta ? 'tightens' : 'loosens'} (${mb} → ${mh})`)
    }
    if (METRICAS_DE_FUNCAO.includes(m) && b.metricas[m].limite !== h.metricas[m].limite) {
      const aperta = h.metricas[m].limite < b.metricas[m].limite
      motivo(nome, `metricas.${m}.limite`, aperta, `${aperta ? 'tightens' : 'loosens'} (${b.metricas[m].limite} → ${h.metricas[m].limite})`)
    }
  }
}

function compararPiso(textoBase, textoHead, motivo) {
  const nome = 'coverage-floor.json'
  const b = lerJson(textoBase, problemaDoPiso)
  const h = lerJson(textoHead, problemaDoPiso)
  if (!b || !h) return motivo(nome, '-', false, 'not provable (a text that does not read, or an unknown key)')
  if (b.tolerancia !== h.tolerancia) {
    const aperta = h.tolerancia < b.tolerancia
    motivo(nome, 'tolerancia', aperta, `${aperta ? 'tightens' : 'loosens'} (${b.tolerancia} → ${h.tolerancia})`)
  }
  const pacotes = [...new Set([...Object.keys(b.pacotes), ...Object.keys(h.pacotes)])].sort()
  for (const p of pacotes) {
    if (!(p in h.pacotes)) {
      motivo(nome, `pacotes.${p}`, false, 'loosens (the package disappears)')
      continue
    }
    if (!(p in b.pacotes)) {
      motivo(nome, `pacotes.${p}`, false, 'loosens (a new package, which the target already measures)')
      continue
    }
    for (const campo of CAMPOS_DO_PISO) {
      const vb = b.pacotes[p][campo]
      const vh = h.pacotes[p][campo]
      if (vb === vh) continue
      const chave = `pacotes.${p}.${campo}`
      if (vh === undefined) motivo(nome, chave, false, 'loosens (the field disappears)')
      else if (vb === undefined) motivo(nome, chave, false, 'not provable (a new field)')
      else motivo(nome, chave, vh > vb, `${vh > vb ? 'tightens' : 'loosens'} (${vb} → ${vh})`)
    }
  }
}

// The lines are compared as text, in a multiset: removing one tightens, adding or changing one loosens.
function compararExcecoes(textoBase, textoHead, motivo) {
  const contar = (texto) => {
    const m = new Map()
    for (const { texto: l } of linhasDeExcecao(texto)) m.set(l.trim(), (m.get(l.trim()) ?? 0) + 1)
    return m
  }
  const b = contar(textoBase)
  const h = contar(textoHead)
  for (const [l, n] of h) if (n > (b.get(l) ?? 0)) motivo('excecoes', l, false, 'loosens (a line added or changed)')
  for (const [l, n] of b) if (n > (h.get(l) ?? 0)) motivo('excecoes', l, true, 'tightens (a line removed)')
}
