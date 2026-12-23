/**
 * Ready 2 Go: repassa os nomes da lista de desconto do site pro VipMe.
 *
 * Por que existe: a API do VipMe não libera chamada direta do navegador
 * (sem CORS). Este Apps Script recebe os nomes do site e os entrega ao mesmo
 * endpoint que a página pública do VipMe usa (PublicPage/AddAttendings).
 * Essa API não é documentada pelo VipMe e pode mudar sem aviso: por isso o
 * site tem plano B (abre o WhatsApp da promoter com os nomes).
 *
 * Como instalar (uma vez):
 * 1. script.google.com > Novo projeto. Apagar o que vier, colar este arquivo
 *    inteiro e salvar.
 * 2. Implantar > Nova implantação > tipo "App da Web".
 *    Executar como: Eu. Quem pode acessar: Qualquer pessoa.
 * 3. Autorizar com a conta do João e copiar o endereço que termina em /exec.
 *    Esse endereço vai na constante ENDPOINT_PADRAO de assets/js/lista-desconto.js.
 *
 * Se mudar este código depois: Implantar > Gerenciar implantações > editar
 * (lápis) > Versão: Nova versão. Assim o endereço /exec continua o mesmo.
 *
 * Este arquivo fica no repositório só como referência (fora do site pelo
 * .vercelignore). Não tem senha nem chave nenhuma aqui. O repositório é
 * público: quem ler isto vê as travas abaixo, então nenhuma delas depende
 * de segredo.
 *
 * Travas (revisão de segurança de 11/11/2026):
 * - Só aceita lista que (1) existe no VipMe, (2) pertence a uma das empresas
 *   abaixo, (3) é do evento informado, (4) está aberta e (5) pede só o campo
 *   nome. Casa nova (outra empresa no VipMe): acrescentar o idCompany em
 *   EMPRESAS e publicar nova versão.
 * - O promoter vem DAQUI (PROMOTER), nunca do site: ninguém credita nome a
 *   outro promoter. Outra promoter usando o site: mudar a constante.
 * - Limite de volume (global, porque o Apps Script não enxerga o IP de quem
 *   chama): por minuto (conta quando o pedido vai consultar a lista no VipMe) e
 *   pedidos e nomes por dia (contam só depois que a lista passou na conferência,
 *   então lista falsa não gasta o limite do dia). Passou do limite, o site
 *   mostra o botão do WhatsApp (plano B). Pedido malformado é recusado antes e
 *   não gasta nada. Quem tem o endereço ainda pode manter o limite por minuto
 *   esgotado com um laço (o formulário cai no WhatsApp); só CAPTCHA resolveria.
 * - Nome: só letras, espaço, apóstrofo, hífen e ponto, 2 a 80 caracteres e
 *   pelo menos 2 palavras. O texto é normalizado (Unicode composto, sem
 *   caracteres invisíveis) antes de conferir.
 * - Pedido com mais de 100 nomes é recusado antes de olhar nome por nome (e
 *   sem gastar limite). A resposta só devolve, em skippedNames, nomes que o
 *   próprio pedido enviou (nunca nome de outra pessoa da lista).
 * Risco aceito pelo João (11/11/2026): quem souber o id de OUTRA lista aberta
 * da mesma empresa pode pôr nome nela (só escrita). Não há tabela de listas
 * permitidas porque cada festa nova exigiria mexer aqui.
 */

var API = 'https://api-v2.vipme.com.br/v2.0/PublicPage/';
// Empresa (casa) no VipMe -> id da promoter nela. O site não escolhe.
var PROMOTERS = {
  13185: 54799, // Vilarô (Arena das Atléticas, Nostalgic, Black Party)
  14519: 59834, // Vilarō (Baile do Egito)
  8040: 61064   // Baronês (Will DF)
};
var MAX_NOMES = 50;      // limite do próprio VipMe por envio
var LOTE = 10;           // lista de um nome por vez: quantos vão ao mesmo tempo

var LIMITE_POR_MINUTO = 30;   // pedidos ao VipMe por minuto, no total
var LIMITE_PEDIDOS_DIA = 2000; // pedidos por dia (cada um gasta 2 chamadas externas)
var LIMITE_NOMES_DIA = 3000;   // nomes por dia
var FUSO = 'America/Cuiaba';

function responder(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function limparNome(n) {
  return String(n == null ? '' : n).normalize('NFC')
    .replace(/\u200b/g, ' ')                                   // espaço de largura zero separa palavras
    .replace(/[\u200c-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u00ad\u180e\ufeff]/g, '')  // outros invisíveis somem
    .replace(/[\u0080-\u009f]/g, ' ')                          // controles C1 (inclui o NEL)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Chave pra comparar nomes sem ligar pra maiúscula, espaço ou acento composto.
function chaveNome(n) {
  return limparNome(n).toLowerCase();
}

// Letras (com acento), espaço, apóstrofo, hífen e ponto. Não pode começar com
// símbolo (evita fórmula de planilha e marcação no painel do VipMe).
function nomeValido(n) {
  return n.length >= 2 && n.length <= 80 && n.split(' ').length >= 2 &&
    /^[\p{L}][\p{L} '’´.\-]*$/u.test(n);
}

// Conta o pedido nos limites. Duas fases, pra pedido que não chega a entregar
// nome não gastar o limite do dia de todas as listas:
//   'consulta' (antes de olhar a lista no VipMe): só o limite por minuto, que
//     protege as chamadas externas;
//   'entrega' (lista conferida, antes de entregar os nomes): pedidos e nomes do dia.
// Devolve true se pode seguir. Falha fechado: sem trava ou com erro, recusa.
function dentroDoLimite(fase, qtdNomes) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return false;
  try {
    var p = PropertiesService.getScriptProperties();
    var agora = new Date();
    var kMin = 'min_' + Math.floor(agora.getTime() / 60000);
    var dia = Utilities.formatDate(agora, FUSO, 'yyyyMMdd');
    var kPed = 'ped_' + dia, kNom = 'nom_' + dia;
    var todas = p.getProperties();
    var nMin = Number(todas[kMin]) || 0;
    var nPed = Number(todas[kPed]) || 0;
    var nNom = Number(todas[kNom]) || 0;
    var consulta = fase === 'consulta';
    if (consulta ? nMin >= LIMITE_POR_MINUTO
                 : (nPed >= LIMITE_PEDIDOS_DIA || nNom + qtdNomes > LIMITE_NOMES_DIA)) {
      return false;
    }
    // Limpa contadores de minutos e dias antigos pra a lista não crescer.
    Object.keys(todas).forEach(function (k) {
      if ((k.indexOf('min_') === 0 && k !== kMin) ||
          ((k.indexOf('ped_') === 0 || k.indexOf('nom_') === 0) && k.slice(4) !== dia)) {
        p.deleteProperty(k);
      }
    });
    var novo = {};
    if (consulta) {
      novo[kMin] = String(nMin + 1);
    } else {
      novo[kPed] = String(nPed + 1);
      novo[kNom] = String(nNom + qtdNomes);
    }
    p.setProperties(novo);
    return true;
  } catch (e) {
    return false;
  } finally {
    lock.releaseLock();
  }
}

// Pedido pro VipMe (POST em JSON).
function pedido(rota, dados) {
  return {
    url: API + rota,
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(dados),
    muteHttpExceptions: true
  };
}

function lerResposta(r) {
  var out = {};
  try { out = JSON.parse(r.getContentText()) || {}; } catch (x) { out = {}; }
  if (r.getResponseCode() >= 400 && out.success !== false) {
    out = { success: false, message: 'VipMe indisponível' };
  }
  return out;
}

function enviarVarios(base, nomes) {
  var p = pedido('AddAttendings', {
    idEvent: base.idEvent, idList: base.idList, idPromoter: base.idPromoter, names: nomes
  });
  return lerResposta(UrlFetchApp.fetch(p.url, p));
}

// Lista de um nome por envio: manda um a um, em grupos de LOTE ao mesmo tempo
// (o site desiste depois de 15 s), e junta as respostas no formato do envio de
// vários. Só é sucesso se nenhum nome falhou de verdade: com falha, o site
// oferece o WhatsApp com todos os nomes, e o VipMe ignora os repetidos.
function enviarUmPorVez(base, nomes) {
  var adicionados = 0, repetidos = [], falha = '';
  for (var i = 0; i < nomes.length && !falha; i += LOTE) {
    var grupo = nomes.slice(i, i + LOTE);
    var respostas = UrlFetchApp.fetchAll(grupo.map(function (nome) {
      return pedido('AddAttending', {
        idEvent: base.idEvent, idList: base.idList, idPromoter: base.idPromoter,
        name: nome, email: '', phone: '', birthday: '', document: ''
      });
    }));
    respostas.forEach(function (r, k) {
      var o = lerResposta(r);
      if (o.success) adicionados++;
      else if (o.alreadyOnList) repetidos.push(grupo[k]);
      else falha = falha || String(o.message || 'VipMe indisponível');
    });
  }
  return {
    success: !falha && adicionados > 0,
    message: falha,
    addedCount: adicionados,
    skippedNames: repetidos
  };
}

function doPost(e) {
  try {
    var corpo = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var idEvent = Number(corpo.idEvent), idList = Number(corpo.idList);
    if (!(Number.isInteger(idEvent) && idEvent > 0 && Number.isInteger(idList) && idList > 0) ||
        !Array.isArray(corpo.names)) {
      return responder({ success: false, message: 'Pedido inválido' });
    }
    // Pedido enorme: recusa antes do laço (barato, e não gasta limite).
    if (corpo.names.length > MAX_NOMES * 2) {
      return responder({ success: false, message: 'Envie de 1 a ' + MAX_NOMES + ' nomes' });
    }

    // Nomes: 1 a 50, só caracteres de nome, com sobrenome.
    var nomes = [];
    for (var i = 0; i < corpo.names.length; i++) {
      var n = limparNome(corpo.names[i]);
      if (!n) continue;
      if (!nomeValido(n)) {
        return responder({ success: false, message: 'Informe nome e sobrenome, só com letras' });
      }
      nomes.push(n);
    }
    if (nomes.length < 1 || nomes.length > MAX_NOMES) {
      return responder({ success: false, message: 'Envie de 1 a ' + MAX_NOMES + ' nomes' });
    }

    // Daqui pra baixo o pedido chama o VipMe: conta no limite por minuto.
    if (!dentroDoLimite('consulta', nomes.length)) {
      return responder({ success: false, limited: true, message: 'Muitos envios agora, tente de novo em instantes' });
    }

    // Confere a lista no VipMe antes de entregar qualquer nome.
    var lista = JSON.parse(UrlFetchApp.fetch(
      API + 'GetEventListData?eventListId=' + idList,
      { muteHttpExceptions: true }
    ).getContentText() || '{}');
    var ld = lista.listDetail || {}, ev = lista.eventDetail || {}, cfg = lista.publicPageConfig || {};
    var campos = (ld.fields || []).map(function (c) { return c.fieldName; });
    if (ld.id !== idList || ev.id !== idEvent || !Object.prototype.hasOwnProperty.call(PROMOTERS, cfg.idCompany)) {
      return responder({ success: false, message: 'Lista não reconhecida' });
    }
    if (ld.isClosed || ld.isLocked) {
      return responder({ success: false, message: 'Lista encerrada' });
    }
    if (campos.length !== 1 || campos[0] !== 'name') {
      return responder({ success: false, message: 'Lista pede outros dados' });
    }

    // Lista conferida: agora conta os pedidos e nomes do dia (só o que de fato
    // seria entregue ao VipMe gasta o limite diário).
    if (!dentroDoLimite('entrega', nomes.length)) {
      return responder({ success: false, limited: true, message: 'Muitos envios agora, tente de novo em instantes' });
    }

    // A lista diz como aceita nomes (mesma escolha que a página do VipMe faz):
    // vários de uma vez (AddAttendings) ou um por envio (AddAttending).
    var base = { idEvent: idEvent, idList: idList, idPromoter: PROMOTERS[cfg.idCompany] };
    var out = ld.allowMultipleNames === true ? enviarVarios(base, nomes) : enviarUmPorVez(base, nomes);
    // Só devolve, como repetido, nome que este pedido enviou (comparando sem
    // ligar pra maiúscula ou espaço) e com a grafia que a pessoa mandou. O
    // total que o VipMe apontou segue em skippedCount.
    var enviados = Object.create(null);  // sem protótipo: 'constructor' não vira nome enviado
    nomes.forEach(function (n) { enviados[chaveNome(n)] = n; });
    var brutos = Array.isArray(out.skippedNames) ? out.skippedNames : [];
    var repetidos = [];
    brutos.forEach(function (x) {
      if (typeof x !== 'string') return;
      var enviado = enviados[chaveNome(x)];
      if (enviado && repetidos.indexOf(enviado) < 0 && repetidos.length < MAX_NOMES) repetidos.push(enviado);
    });
    return responder({
      success: !!out.success,
      message: String(out.message || '').slice(0, 200),
      addedCount: Number(out.addedCount) || 0,
      skippedNames: repetidos,
      skippedCount: Math.min(brutos.length, MAX_NOMES)
    });
  } catch (err) {
    return responder({ success: false, message: 'Erro ao processar' });
  }
}

// Abrir o endereço /exec no navegador só mostra que está de pé.
function doGet() {
  return responder({ ok: true, servico: 'Ready 2 Go · lista VipMe' });
}
