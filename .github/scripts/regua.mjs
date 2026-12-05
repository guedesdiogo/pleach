// A régua da catraca do prumo: o docs/designs/catraca.md do guedesdiogo/prumo, seções 2, 10 e 13.
// Copie para .github/scripts/regua.mjs, com a catraca ou com o portão. Só com os módulos do Node e
// sem efeito na importação, porque o portão a roda sem o npm ci.
//
// Os mapas que as funções recebem vão do nome do arquivo em .prumo/qualidade/ (catraca.json,
// coverage-floor.json, excecoes, portao.json) para o texto dele.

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
// A exceção não serve à cobertura, que só desce pelo piso, nem ao código morto (seção 10).
export const REGRAS_DA_EXCECAO = METRICAS.filter((m) => m !== 'cobertura' && m !== 'codigo-morto')
export const SEPARADOR = ' · '
export const VALIDADE_MAXIMA = 90
const DATA = /^\d{4}-\d{2}-\d{2}$/

// Um glob do portao.json: o ** é um segmento inteiro (qualquer número de pastas), o * é qualquer
// texto sem / e o ? é um caractere sem /. Nenhuma outra sintaxe.
export function globValido(glob) {
  if (typeof glob !== 'string' || glob === '' || /[[\]{}()!\\]/.test(glob)) return false
  return glob.split('/').every((s) => s === '**' || !s.includes('**'))
}

// O glob em RegExp. O ** casa também as pastas que começam por ponto, que o path.matchesGlob do Node
// deixa de fora: com ele, o **/CLAUDE.md não casaria o a/.x/CLAUDE.md.
export function globRegex(glob) {
  const partes = glob.split('/')
  let re = ''
  partes.forEach((s, i) => {
    const ultima = i === partes.length - 1
    if (s === '**') {
      re += ultima ? '.+' : '(?:.*/)?'
      return
    }
    re += s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    if (!ultima) re += '/'
  })
  // O s faz o . casar também as quebras de linha, que o git aceita num nome de arquivo: sem ele, o
  // .claude/x\n/SKILL.md escaparia do .claude/**.
  return new RegExp(`^${re}$`, 's')
}

// O modo de uma métrica: o texto, ou o modo do objeto nas de função.
export const modoDe = (valor) => (typeof valor === 'string' ? valor : valor?.modo)

const objeto = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
const textoNaoVazio = (v) => typeof v === 'string' && v !== ''

// O catraca.json: devolve o problema, ou null quando ele está no formato.
export function problemaDaCatraca(c) {
  if (!objeto(c)) return 'não é um objeto'
  const sobra = Object.keys(c).filter((k) => !CHAVES_DA_CATRACA.includes(k))
  if (sobra.length) return `a chave ${sobra[0]} é desconhecida`
  const falta = CHAVES_DA_CATRACA.filter((k) => !(k in c))
  if (falta.length) return `falta a chave ${falta[0]}`
  if (c.versao !== 1) return 'o versao não é 1'
  for (const k of LISTAS) {
    if (!Array.isArray(c[k]) || !c[k].every(textoNaoVazio)) return `o ${k} não é uma lista de textos`
  }
  for (const k of LISTAS_DE_GLOB) {
    const ruim = c[k].find((g) => !globValido(g))
    if (ruim !== undefined) return `o ${k} tem o glob ${ruim}, fora da sintaxe do **, do * e do ?`
  }
  const ruim = c.arquivosDeTeste.find((g) => !c.naoProduto.includes(g))
  if (ruim !== undefined) return `o item ${ruim} do arquivosDeTeste não está no naoProduto`
  const host = c.hostsProprios.find((h) => /\s|:\/\//.test(h))
  if (host !== undefined) return `o item ${host} do hostsProprios não é um host, nem um host com o começo de um caminho`
  if (c.tsconfigReferencia !== null && !textoNaoVazio(c.tsconfigReferencia)) return 'o tsconfigReferencia não é um caminho nem null'
  if (!objeto(c.metricas)) return 'o metricas não é um objeto'
  const sobraM = Object.keys(c.metricas).filter((m) => !METRICAS.includes(m))
  if (sobraM.length) return `a métrica ${sobraM[0]} é desconhecida`
  const faltaM = METRICAS.filter((m) => !(m in c.metricas))
  if (faltaM.length) return `falta a métrica ${faltaM[0]}`
  for (const m of METRICAS) {
    const v = c.metricas[m]
    if (METRICAS_DE_FUNCAO.includes(m)) {
      if (!objeto(v) || Object.keys(v).sort().join(',') !== 'limite,modo') return `a métrica ${m} não é um objeto com o modo e o limite`
      if (!MODOS.includes(v.modo)) return `o modo da métrica ${m} não é desligada, aviso nem erro`
      if (!Number.isInteger(v.limite) || v.limite <= 0) return `o limite da métrica ${m} não é um inteiro maior que zero`
    } else if (!MODOS.includes(v)) return `o modo da métrica ${m} não é desligada, aviso nem erro`
  }
  if (c.metricas['codigo-morto'] !== 'desligada') return 'a métrica codigo-morto só aceita desligada'
  return null
}

// O coverage-floor.json: devolve o problema, ou null.
export function problemaDoPiso(p) {
  if (!objeto(p)) return 'não é um objeto'
  if (Object.keys(p).sort().join(',') !== 'pacotes,tolerancia') return 'as chaves são o tolerancia e o pacotes, e nenhuma outra'
  if (typeof p.tolerancia !== 'number' || !(p.tolerancia >= 0 && p.tolerancia <= 5)) return 'o tolerancia não é um número de 0 a 5'
  if (!objeto(p.pacotes)) return 'o pacotes não é um objeto'
  for (const [pacote, campos] of Object.entries(p.pacotes)) {
    if (pacote === '' || pacote.startsWith('/') || pacote.endsWith('/')) return `o pacote ${pacote} não é o caminho de um diretório do repo`
    if (!objeto(campos)) return `o pacote ${pacote} não é um objeto`
    for (const [campo, valor] of Object.entries(campos)) {
      if (!CAMPOS_DO_PISO.includes(campo)) return `o campo ${campo} do pacote ${pacote} é desconhecido`
      if (typeof valor !== 'number' || !(valor >= 0 && valor <= 100)) return `o ${campo} do pacote ${pacote} não é um número de 0 a 100`
    }
  }
  return null
}

// Os dias entre duas datas AAAA-MM-DD.
export const diasEntre = (de, ate) => Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 864e5)
const dataValida = (d) => DATA.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d

// As linhas do excecoes que contam: sem as vazias e as de #.
export const linhasDeExcecao = (texto) =>
  (texto ?? '').split('\n').map((l, i) => ({ texto: l.replace(/\r$/, ''), linha: i + 1 })).filter((l) => l.texto.trim() !== '' && !l.texto.trim().startsWith('#'))

// Uma linha do excecoes: a exceção, ou o problema.
export function lerExcecao(texto, hoje) {
  const campos = texto.trim().split(SEPARADOR)
  if (campos.length !== 5) return { problema: `a linha tem ${campos.length} campos, e não os 5 da regra · arquivo · trecho · motivo · validade` }
  const [regra, arquivo, trecho, motivo, validade] = campos.map((c) => c.trim())
  if (!REGRAS_DA_EXCECAO.includes(regra)) return { problema: `a regra ${regra} não aceita exceção` }
  if (arquivo === '' || arquivo.includes('*')) return { problema: 'o arquivo não é um caminho exato' }
  if (trecho === '') return { problema: 'falta o trecho' }
  if (regra === 'testes' && !/^\d+$/.test(trecho)) return { problema: 'o trecho da testes não é o número de declarações' }
  if (regra === 'config-opaca' && trecho !== '-') return { problema: 'o trecho da config-opaca é -' }
  if (motivo === '') return { problema: 'falta o motivo' }
  if (!dataValida(validade)) return { problema: `a validade ${validade} não é uma data AAAA-MM-DD` }
  if (diasEntre(hoje, validade) > VALIDADE_MAXIMA) return { problema: `a validade ${validade} passa dos ${VALIDADE_MAXIMA} dias depois de ${hoje}` }
  return { excecao: { regra, arquivo, trecho, motivo, validade } }
}

// A régua (seções 2 e 10): o mapa e o dia de hoje em São Paulo. A régua existe quando há o
// catraca.json; o coverage-floor.json é obrigatório com ele, e o excecoes, opcional.
export function lerRegua(arquivos, hoje) {
  const erros = []
  const json = (nome) => {
    const texto = arquivos[nome]
    if (texto == null) {
      erros.push(`${PASTA}/${nome}: o arquivo falta`)
      return null
    }
    try {
      return JSON.parse(texto)
    } catch (e) {
      erros.push(`${PASTA}/${nome}: não é JSON (${e.message})`)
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

// A prova do aperto (seção 13): devolve { aperto, motivos }. Cada motivo é «<arquivo> · <chave> ·
// <sentido>», com os que não apertam antes.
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
      if (nome === 'excecoes' && h == null) motivo(nome, '-', true, 'aperta (o arquivo apagado)')
      else motivo(nome, '-', false, h == null ? 'afrouxa (o arquivo apagado)' : 'afrouxa (o arquivo novo)')
      continue
    }
    if (nome === 'catraca.json') compararCatraca(b, h, motivo)
    else if (nome === 'coverage-floor.json') compararPiso(b, h, motivo)
    else if (nome === 'excecoes') compararExcecoes(b, h, motivo)
    else if (nome === 'portao.json') motivo(nome, '-', false, 'não se prova (governa o portão)')
    else motivo(nome, '-', false, 'não se prova (o arquivo não é da régua)')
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
  if (!b || !h) return motivo(nome, '-', false, 'não se prova (um texto que não lê, ou uma chave desconhecida)')
  for (const k of ['versao', ...LISTAS, 'tsconfigReferencia']) {
    if (!iguais(b[k], h[k])) motivo(nome, k, false, 'não se prova (toda mudança)')
  }
  for (const m of METRICAS) {
    const mb = modoDe(b.metricas[m])
    const mh = modoDe(h.metricas[m])
    if (mb !== mh) {
      const aperta = ORDEM_DO_MODO[mh] > ORDEM_DO_MODO[mb]
      motivo(nome, `metricas.${m}`, aperta, `${aperta ? 'aperta' : 'afrouxa'} (${mb} → ${mh})`)
    }
    if (METRICAS_DE_FUNCAO.includes(m) && b.metricas[m].limite !== h.metricas[m].limite) {
      const aperta = h.metricas[m].limite < b.metricas[m].limite
      motivo(nome, `metricas.${m}.limite`, aperta, `${aperta ? 'aperta' : 'afrouxa'} (${b.metricas[m].limite} → ${h.metricas[m].limite})`)
    }
  }
}

function compararPiso(textoBase, textoHead, motivo) {
  const nome = 'coverage-floor.json'
  const b = lerJson(textoBase, problemaDoPiso)
  const h = lerJson(textoHead, problemaDoPiso)
  if (!b || !h) return motivo(nome, '-', false, 'não se prova (um texto que não lê, ou uma chave desconhecida)')
  if (b.tolerancia !== h.tolerancia) {
    const aperta = h.tolerancia < b.tolerancia
    motivo(nome, 'tolerancia', aperta, `${aperta ? 'aperta' : 'afrouxa'} (${b.tolerancia} → ${h.tolerancia})`)
  }
  const pacotes = [...new Set([...Object.keys(b.pacotes), ...Object.keys(h.pacotes)])].sort()
  for (const p of pacotes) {
    if (!(p in h.pacotes)) {
      motivo(nome, `pacotes.${p}`, false, 'afrouxa (o pacote some)')
      continue
    }
    if (!(p in b.pacotes)) {
      motivo(nome, `pacotes.${p}`, false, 'afrouxa (o pacote novo, que a meta já mede)')
      continue
    }
    for (const campo of CAMPOS_DO_PISO) {
      const vb = b.pacotes[p][campo]
      const vh = h.pacotes[p][campo]
      if (vb === vh) continue
      const chave = `pacotes.${p}.${campo}`
      if (vh === undefined) motivo(nome, chave, false, 'afrouxa (o campo some)')
      else if (vb === undefined) motivo(nome, chave, false, 'não se prova (o campo novo)')
      else motivo(nome, chave, vh > vb, `${vh > vb ? 'aperta' : 'afrouxa'} (${vb} → ${vh})`)
    }
  }
}

// As linhas se comparam como texto, num multiconjunto: tirar aperta, pôr ou mudar afrouxa.
function compararExcecoes(textoBase, textoHead, motivo) {
  const contar = (texto) => {
    const m = new Map()
    for (const { texto: l } of linhasDeExcecao(texto)) m.set(l.trim(), (m.get(l.trim()) ?? 0) + 1)
    return m
  }
  const b = contar(textoBase)
  const h = contar(textoHead)
  for (const [l, n] of h) if (n > (b.get(l) ?? 0)) motivo('excecoes', l, false, 'afrouxa (a linha posta ou mudada)')
  for (const [l, n] of b) if (n > (h.get(l) ?? 0)) motivo('excecoes', l, true, 'aperta (a linha tirada)')
}
