import mongoose from "mongoose";
import Atendimento from "../models/Atendimento.js";
import Area from "../models/Area.js";
import { Usuario } from "../models/Usuario.js";
import { emitToAll, emitToRoom } from "../socketManager.js";
import { getFileInfo } from "../middleware/upload.js";

const normalizarPrioridade = (prioridade) => {
  if (!prioridade || typeof prioridade !== 'string') return 'Média Prioridade';
  const p = prioridade.trim();
  if (/^baixa/i.test(p)) return 'Baixa Prioridade';
  if (/^m[ée]dia/i.test(p)) return 'Média Prioridade';
  if (/^alta/i.test(p)) return 'Alta Prioridade';
  if (/urgente/i.test(p)) return 'Urgente';
  return p;
};

const normalizarArea = (area) => {
  if (!area || typeof area !== 'string') return area;
  const mapa = {
    'logistica': 'Logistica',
    'logística': 'Logistica',
    'ti': 'T.I',
    't.i': 'T.I',
    't.i.': 'T.I',
    'comercial': 'Comercial',
    'compras': 'Compras',
    'compra': 'Compras',
    'contas a pagar': 'Contas a Pagar',
    'contas a receber': 'Contas a Receber'
  };
  return mapa[area.toLowerCase().trim()] || area.trim();
};

const filtrarComentariosPrivados = (obj, usuario) => {
  if (!obj || !Array.isArray(obj.comentarios)) return [];
  const ehSupervisor = usuario?.perfilAcesso === 'supervisor';
  const atendenteId = obj.atendente
    ? (obj.atendente._id ? obj.atendente._id.toString() : obj.atendente.toString())
    : null;
  const ehAtendente = atendenteId && usuario?.id && atendenteId === usuario.id.toString();
  return obj.comentarios
    .filter(c => !c.isPrivado || ehSupervisor || ehAtendente)
    .map(c => {
      if (!c.usuario) c.usuario = { nomeCompleto: 'Usuário Removido' };
      if (c.anexo) c.anexo = limparCaminhoAnexo(c.anexo);
      return c;
    });
};

const calcularDataLimite = (prioridade, dataBase = new Date()) => {
  const normalizada = normalizarPrioridade(prioridade);
  const horas = {
    'Urgente': 4,
    'Alta Prioridade': 24,
    'Média Prioridade': 48,
    'Baixa Prioridade': 72
  };
  const horasAdicionais = horas[normalizada] || 48;
  const base = dataBase instanceof Date && !isNaN(dataBase.getTime()) ? dataBase : new Date(dataBase);
  const dataLimite = new Date(isNaN(base.getTime()) ? Date.now() : base.getTime());
  dataLimite.setHours(dataLimite.getHours() + horasAdicionais);
  return dataLimite;
};

// Helper: Limpa caminhos de ficheiros guardados no banco para o formato padrão /uploads/nome
// Para URLs do Cloudinary (http...) não faz nada, apenas retorna o objeto intacto.
const limparCaminhoAnexo = (anexo) => {
  if (!anexo || !anexo.caminho) return anexo;
  // Se já for uma URL completa (Cloudinary), retorna sem modificar
  if (anexo.caminho.startsWith('http') || (anexo.url && anexo.url.startsWith('http'))) return anexo;
  // Extrai apenas o nome do arquivo, prevenindo caminhos absolutos como C:\... ou /home/...
  const nomeArquivo = anexo.caminho.split(/[\\/]/).pop();
  anexo.caminho = `/uploads/${nomeArquivo}`;
  anexo.url = `/uploads/${nomeArquivo}`;
  return anexo;
};

// Helper: Determina os limites de início (00:00:00) e fim (23:59:59.999) do dia para um determinado fuso horário
const obterLimitesDiaTimezone = (timeZone = 'America/Sao_Paulo') => {
  const agora = new Date();
  
  // 1. Obtém a data local formatada como YYYY-MM-DD
  const formatador = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const dataLocal = formatador.format(agora);

  // 2. Extrai o fuso horário no formato "+-HH:MM"
  const formatadorLongOffset = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset'
  });
  const partes = formatadorLongOffset.formatToParts(agora);
  const tzPart = partes.find(p => p.type === 'timeZoneName')?.value || 'GMT-03:00';
  
  let offset = '-03:00';
  const match = tzPart.match(/GMT([+-]\d+)(?::(\d+))?/);
  if (match) {
    const sinal = match[1][0];
    const horas = match[1].replace(/[+-]/, '').padStart(2, '0');
    const minutos = (match[2] || '00').padStart(2, '0');
    offset = `${sinal}${horas}:${minutos}`;
  }

  // 3. Constrói a data exata de início e fim no fuso horário alvo
  const startOfDay = new Date(`${dataLocal}T00:00:00.000${offset}`);
  const endOfDay = new Date(`${dataLocal}T23:59:59.999${offset}`);

  return { startOfDay, endOfDay };
};

export const criarAtendimento = async (req, res) => {
  try {
    if (req.usuario.perfilAcesso !== 'supervisor' && req.usuario.perfilAcesso !== 'atendente') {
        return res.status(403).json({ message: "Acesso negado." });
    }
    
    const dadosParaSalvar = { ...req.body };
    
    if (dadosParaSalvar.anexo) {
      dadosParaSalvar.anexo = limparCaminhoAnexo(dadosParaSalvar.anexo);
    }
    
    if (!dadosParaSalvar.numeroProtocolo) {
        dadosParaSalvar.numeroProtocolo = `AUTO-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    }

    // Garante que se o atendente vier vazio, é o próprio criador
    if (!dadosParaSalvar.atendente || dadosParaSalvar.atendente === "null" || dadosParaSalvar.atendente === "") {
        dadosParaSalvar.atendente = req.usuario.id;
    }

    dadosParaSalvar.nivelPrioridade = normalizarPrioridade(dadosParaSalvar.nivelPrioridade || dadosParaSalvar.prioridade || 'Média Prioridade');
    dadosParaSalvar.dataLimite = calcularDataLimite(dadosParaSalvar.nivelPrioridade);

    // Suporte a múltiplos arquivos (req.files) e compatibilidade com req.file
    const arquivos = req.files && req.files.length > 0 ? req.files : (req.file ? [req.file] : []);
    if (arquivos.length > 0) {
      dadosParaSalvar.anexos = arquivos.map(f => getFileInfo(f));
      // Retrocompatibilidade: mantém o campo anexo com o primeiro arquivo
      dadosParaSalvar.anexo = dadosParaSalvar.anexos[0];
    }

    const novoAtendimento = new Atendimento({ ...dadosParaSalvar, criadoPor: req.usuario.id });
    await novoAtendimento.save();

    // Se o frontend injetar chamadoPai pela rota padrão, atrela bidirecionalmente
    if (dadosParaSalvar.chamadoPai) {
      await Atendimento.findByIdAndUpdate(dadosParaSalvar.chamadoPai, { $push: { subChamados: novoAtendimento._id } });
    }

    const populado = await Atendimento.findById(novoAtendimento._id)
      .populate('criadoPor', 'nomeCompleto')
      .populate('atendente', 'nomeCompleto')
      .populate('comentarios.usuario', 'nomeCompleto')
      .populate('chamadoPai', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade')
      .populate('subChamados', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade');

    // 🔔 Socket.io: Notifica todos os clientes sobre o novo chamado
    emitToAll('chamado:novo', populado);

    // 🔔 Socket.io: Notificação pessoal rica para o atendente responsável
    const atendenteId = dadosParaSalvar.atendente;
    if (atendenteId && atendenteId.toString() !== req.usuario.id.toString()) {
      emitToRoom(`user:${atendenteId}`, 'notificacao:nova', {
        id: `atd-${populado._id}-${Date.now()}`,
        tipo: 'chamado_atribuido',
        titulo: 'Novo Chamado Atribuído',
        mensagem: `O chamado #${populado.numeroProtocolo} (${populado.assuntoEspecifico || populado.categoriaAssunto}) foi atribuído a você.`,
        autor: populado.criadoPor?.nomeCompleto || 'Sistema',
        chamadoId: populado._id,
        numeroProtocolo: populado.numeroProtocolo,
        nomeCliente: populado.nomeCliente || populado.tipoCliente,
        assunto: populado.assuntoEspecifico || populado.categoriaAssunto,
        prioridade: populado.nivelPrioridade,
        status: populado.avanco,
        timestamp: new Date().toISOString(),
        lida: false
      });
    }

    res.status(201).json(populado);
  } catch (error) {
    res.status(500).json({ message: "Erro ao criar atendimento", error });
  }
};

export const criarSubChamado = async (req, res) => {
  try {
    if (req.usuario.perfilAcesso !== 'supervisor' && req.usuario.perfilAcesso !== 'atendente') {
        return res.status(403).json({ message: "Acesso negado." });
    }
    
    const { id: paiId } = req.params;
    const atendimentoExistente = await Atendimento.findById(paiId);
    if (!atendimentoExistente) return res.status(404).json({ message: "Chamado Pai não encontrado" });

    const dadosParaSalvar = { ...req.body };
    
    if (dadosParaSalvar.anexo) {
      dadosParaSalvar.anexo = limparCaminhoAnexo(dadosParaSalvar.anexo);
    }
    
    // Herda as informações do cliente do chamado pai caso não tenham sido enviadas na requisição
    if (!dadosParaSalvar.tipoCliente) {
        dadosParaSalvar.tipoCliente = atendimentoExistente.tipoCliente;
    }
    if (!dadosParaSalvar.nomeCliente && atendimentoExistente.nomeCliente) {
        dadosParaSalvar.nomeCliente = atendimentoExistente.nomeCliente;
    }
    
    if (!dadosParaSalvar.numeroProtocolo) {
        // Formato para sub-chamados pode herdar o do pai e anexar um sufixo
        dadosParaSalvar.numeroProtocolo = `${atendimentoExistente.numeroProtocolo}-SUB-${Math.floor(Math.random() * 1000)}`;
    }

    if (!dadosParaSalvar.atendente || dadosParaSalvar.atendente === "null" || dadosParaSalvar.atendente === "") {
        dadosParaSalvar.atendente = req.usuario.id;
    }

    dadosParaSalvar.nivelPrioridade = normalizarPrioridade(dadosParaSalvar.nivelPrioridade || dadosParaSalvar.prioridade || 'Média Prioridade');
    dadosParaSalvar.dataLimite = calcularDataLimite(dadosParaSalvar.nivelPrioridade);
    dadosParaSalvar.chamadoPai = paiId;

    // Suporte a múltiplos arquivos
    const arquivos = req.files && req.files.length > 0 ? req.files : (req.file ? [req.file] : []);
    if (arquivos.length > 0) {
      dadosParaSalvar.anexos = arquivos.map(f => getFileInfo(f));
      dadosParaSalvar.anexo = dadosParaSalvar.anexos[0];
    }

    const novoSubChamado = new Atendimento({ ...dadosParaSalvar, criadoPor: req.usuario.id });
    await novoSubChamado.save();

    // Atualiza o chamado pai (Composite) com a nova "Folha"
    await Atendimento.findByIdAndUpdate(paiId, { $push: { subChamados: novoSubChamado._id } });

    const populado = await Atendimento.findById(novoSubChamado._id)
      .populate('criadoPor', 'nomeCompleto')
      .populate('atendente', 'nomeCompleto')
      .populate('comentarios.usuario', 'nomeCompleto')
      .populate('chamadoPai', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade')
      .populate('subChamados', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade');

    // 🔔 Socket.io: Notifica todos sobre o novo sub-chamado
    emitToAll('chamado:novo', populado);

    // 🔔 Notificação pessoal para o atendente responsável do sub-chamado
    const atendenteSubId = dadosParaSalvar.atendente;
    if (atendenteSubId && atendenteSubId.toString() !== req.usuario.id.toString()) {
      emitToRoom(`user:${atendenteSubId}`, 'notificacao:nova', {
        id: `sub-${populado._id}-${Date.now()}`,
        tipo: 'chamado_atribuido',
        titulo: 'Novo Sub-chamado Atribuído',
        mensagem: `Sub-chamado #${populado.numeroProtocolo} (Pai: #${atendimentoExistente.numeroProtocolo}) atribuído a você.`,
        autor: populado.criadoPor?.nomeCompleto || 'Equipe',
        chamadoId: populado._id,
        numeroProtocolo: populado.numeroProtocolo,
        nomeCliente: populado.nomeCliente || populado.tipoCliente,
        assunto: populado.assuntoEspecifico,
        prioridade: populado.nivelPrioridade,
        status: populado.avanco,
        timestamp: new Date().toISOString(),
        lida: false
      });
    }

    res.status(201).json(populado);
  } catch (error) {
    res.status(500).json({ message: "Erro ao criar sub-chamado", error });
  }
};

export const atualizarAtendimento = async (req, res) => {
  try {
    const { id } = req.params;
    const d = req.body; 

    // ✅ MAPEAMENTO SEGURO: Liga os nomes do Front aos nomes do Banco
    // Utilizando atribuição dinâmica para permitir atualizações parciais (ex: do Kanban)
    // Sem sobrescrever campos existentes com vazio/nulo caso não sejam enviados.
    const dadosFormatados = {};
    
    if (d.cliente || d.tipoCliente) dadosFormatados.tipoCliente = d.cliente || d.tipoCliente;
    if (d.nomeCliente !== undefined) dadosFormatados.nomeCliente = d.nomeCliente;
    if (d.area || d.categoriaAssunto) dadosFormatados.categoriaAssunto = d.area || d.categoriaAssunto;
    if (d.categoria || d.assuntoEspecifico || d.assunto) dadosFormatados.assuntoEspecifico = d.categoria || d.assuntoEspecifico || d.assunto;
    if (d.descricao || d.descricaoDetalhada) dadosFormatados.descricaoDetalhada = d.descricao || d.descricaoDetalhada;
    
    let prioridadeRaw = d.prioridade || d.nivelPrioridade;
    if (prioridadeRaw) {
      prioridadeRaw = prioridadeRaw.trim();
      // Normalização para os valores do Schema
      if (/^baixa/i.test(prioridadeRaw)) prioridadeRaw = "Baixa Prioridade";
      else if (/^m[ée]dia/i.test(prioridadeRaw)) prioridadeRaw = "Média Prioridade";
      else if (/^alta/i.test(prioridadeRaw)) prioridadeRaw = "Alta Prioridade";
      else if (/urgente/i.test(prioridadeRaw)) prioridadeRaw = "Urgente";

      const prioridadesPermitidas = ["Baixa Prioridade", "Média Prioridade", "Alta Prioridade", "Urgente"];
      if (!prioridadesPermitidas.includes(prioridadeRaw)) {
        return res.status(400).json({ message: `Prioridade inválida: ${d.prioridade || d.nivelPrioridade}. Valores permitidos: Baixa Prioridade, Média Prioridade, Alta Prioridade, Urgente` });
      }
      dadosFormatados.nivelPrioridade = prioridadeRaw;
    }

    if (d.status || d.avanco) {
      let avancoRaw = (d.status || d.avanco).trim().toLowerCase();
      // Normalização para valores do Schema
      if (avancoRaw === 'fechado' || avancoRaw === 'concluido') avancoRaw = 'concluido';
      else if (avancoRaw === 'em-andamento' || avancoRaw === 'em andamento') avancoRaw = 'em andamento';
      
      const statusPermitidos = ["aberto", "em andamento", "concluido", "encerrado"];
      if (statusPermitidos.includes(avancoRaw)) {
        dadosFormatados.avanco = avancoRaw;
        if (avancoRaw === 'concluido' || avancoRaw === 'encerrado') {
          dadosFormatados.dataConclusao = new Date();
          dadosFormatados.horaConclusao = new Date().toTimeString().slice(0, 5);
        } else {
          dadosFormatados.dataConclusao = null;
          dadosFormatados.horaConclusao = null;
        }
      }
    }
    
    if (d.atendente !== undefined) {
      // O frontend pode enviar o atendente como string (ID ou nome) ou objeto {_id, nomeCompleto}.
      // Normalizamos para extrair sempre o ID correto.
      let atendenteId = d.atendente;
      if (atendenteId && typeof atendenteId === 'object') {
        atendenteId = atendenteId._id || atendenteId.id;
      }
      if (!atendenteId || atendenteId === "null" || atendenteId === "" || atendenteId === "Não Atribuído") {
        dadosFormatados.atendente = null;
      } else if (mongoose.Types.ObjectId.isValid(atendenteId)) {
        dadosFormatados.atendente = atendenteId;
      }
      // Se atendenteId for uma string de nome inválida (ex: "Nathalia Adorno"), ignora sem alterar o banco.
    }
    if (d.solucao !== undefined) dadosFormatados.solucao = d.solucao;
    if (d.origem !== undefined) dadosFormatados.origem = d.origem;
    // Suporte a múltiplos arquivos no update
    const arquivosUpdate = req.files && req.files.length > 0 ? req.files : (req.file ? [req.file] : []);
    if (arquivosUpdate.length > 0) {
      const novosAnexos = arquivosUpdate.map(f => getFileInfo(f));
      // Adiciona aos anexos existentes via $push no banco, mas aqui usamos $set — empilhamos manualmente
      dadosFormatados.$push = { anexos: { $each: novosAnexos } };
      dadosFormatados.anexo = novosAnexos[0]; // retrocompatibilidade
    } else if (d.anexo !== undefined) {
      dadosFormatados.anexo = d.anexo ? limparCaminhoAnexo(d.anexo) : null;
    }

    const atendimentoExistente = await Atendimento.findById(id);
    if (!atendimentoExistente) return res.status(404).json({ message: "Chamado não encontrado" });

    // ✅ VERIFICAÇÃO DE PERMISSÃO PARA EDIÇÃO
    const ehSupervisor = req.usuario.perfilAcesso === 'supervisor';
    const ehAtendente = req.usuario.perfilAcesso === 'atendente';
    const ehAtendenteResponsavel = atendimentoExistente.atendente && atendimentoExistente.atendente.toString() === req.usuario.id.toString();
    const ehCriador = atendimentoExistente.criadoPor && atendimentoExistente.criadoPor.toString() === req.usuario.id.toString();
    const estaAssumindo = !atendimentoExistente.atendente && dadosFormatados.atendente === req.usuario.id;
    const semAtendente = !atendimentoExistente.atendente;

    // Atendentes podem atualizar qualquer chamado que consigam ver (necessário para o Kanban).
    // Usuários de área específica só podem editar os seus próprios ou sem atendente.
    if (!ehSupervisor && !ehAtendente && !ehAtendenteResponsavel && !ehCriador && !estaAssumindo && !semAtendente) {
      return res.status(403).json({ message: "Acesso negado. Apenas o supervisor, atendentes, o criador ou o atendente responsável podem editar este chamado." });
    }

    // Se o chamado não tiver atendente e o usuário logado for um atendente, associa automaticamente ao assumir/editar
    if (!atendimentoExistente.atendente && req.usuario.perfilAcesso === 'atendente') {
      dadosFormatados.atendente = req.usuario.id;
    }

    // Recalcula o SLA se a prioridade foi alterada ou se o chamado não possuía dataLimite
    const dataBaseSla = atendimentoExistente.dataAtendimento || atendimentoExistente.createdAt || new Date();
    if (dadosFormatados.nivelPrioridade && dadosFormatados.nivelPrioridade !== atendimentoExistente.nivelPrioridade) {
      dadosFormatados.dataLimite = calcularDataLimite(dadosFormatados.nivelPrioridade, dataBaseSla);
    } else if (!atendimentoExistente.dataLimite) {
      dadosFormatados.dataLimite = calcularDataLimite(atendimentoExistente.nivelPrioridade || 'Média Prioridade', dataBaseSla);
    }

    // ✅ CORREÇÃO: Utiliza o $set com os dados formatados limpos
    // Isto garante que não interferimos com a estrutura de árvore do Composite (chamadoPai/subChamados)
    // caso não sejam enviados na request.
    // Separa $push de $set para não conflitar
    const pushOp = dadosFormatados.$push;
    delete dadosFormatados.$push;

    const updateOp = { $set: dadosFormatados };
    if (pushOp) updateOp.$push = pushOp;

    const atualizado = await Atendimento.findByIdAndUpdate(
      id,
      updateOp,
      { new: true }
    )
      .populate('criadoPor', 'nomeCompleto')
      .populate('atendente', 'nomeCompleto')
      .populate('comentarios.usuario', 'nomeCompleto')
      .populate('chamadoPai', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade')
      .populate('subChamados', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade');
    
    if (!atualizado) return res.status(404).json({ message: "Chamado não encontrado" });

    // 🔔 Socket.io: Notifica todos sobre a atualização
    emitToAll('chamado:atualizado', atualizado);

    // Identifica o autor da ação
    let nomeAutor = 'Colega de equipe';
    try {
      const u = await Usuario.findById(req.usuario.id).select('nomeCompleto');
      if (u) nomeAutor = u.nomeCompleto;
    } catch (e) { /* silencioso */ }

    // Identifica o que mudou para criar notificação específica
    const statusMudou = atendimentoExistente.avanco !== atualizado.avanco;
    const atendenteAnteriorId = atendimentoExistente.atendente ? atendimentoExistente.atendente.toString() : null;
    const atendenteNovoId = atualizado.atendente ? (atualizado.atendente._id ? atualizado.atendente._id.toString() : atualizado.atendente.toString()) : null;
    const atendenteMudou = atendenteNovoId && atendenteNovoId !== atendenteAnteriorId;

    let tipoNotif = 'chamado_atualizado';
    let tituloNotif = 'Chamado Atualizado';
    let mensagemNotif = `${nomeAutor} atualizou o chamado #${atualizado.numeroProtocolo}.`;

    if (atendenteMudou) {
      tipoNotif = 'chamado_atribuido';
      tituloNotif = 'Chamado Transferido para Você';
      mensagemNotif = `${nomeAutor} transferiu o chamado #${atualizado.numeroProtocolo} (${atualizado.assuntoEspecifico || atualizado.categoriaAssunto}) para você.`;
    } else if (statusMudou) {
      tipoNotif = 'status_alterado';
      tituloNotif = `Status Alterado: ${atualizado.avanco?.toUpperCase()}`;
      mensagemNotif = `${nomeAutor} alterou o status de #${atualizado.numeroProtocolo} para "${atualizado.avanco}".`;
    }

    const payloadNotif = {
      id: `upd-${atualizado._id}-${Date.now()}`,
      tipo: tipoNotif,
      titulo: tituloNotif,
      mensagem: mensagemNotif,
      autor: nomeAutor,
      chamadoId: atualizado._id,
      numeroProtocolo: atualizado.numeroProtocolo,
      nomeCliente: atualizado.nomeCliente || atualizado.tipoCliente,
      assunto: atualizado.assuntoEspecifico || atualizado.categoriaAssunto,
      prioridade: atualizado.nivelPrioridade,
      status: atualizado.avanco,
      timestamp: new Date().toISOString(),
      lida: false
    };

    // Notifica o novo atendente se for diferente de quem editou
    if (atendenteNovoId && atendenteNovoId !== req.usuario.id.toString()) {
      emitToRoom(`user:${atendenteNovoId}`, 'notificacao:nova', payloadNotif);
    }

    // Notifica o criador do chamado se for diferente de quem editou e do novo atendente
    const criadorId = atualizado.criadoPor ? (atualizado.criadoPor._id ? atualizado.criadoPor._id.toString() : atualizado.criadoPor.toString()) : null;
    if (criadorId && criadorId !== req.usuario.id.toString() && criadorId !== atendenteNovoId) {
      emitToRoom(`user:${criadorId}`, 'notificacao:nova', payloadNotif);
    }
    
    res.json(atualizado);
  } catch (error) {
    console.error("ERRO AO ATUALIZAR ATENDIMENTO:", error);
    res.status(400).json({ message: error.message || "Erro interno ao salvar" });
  }
};

// Helper: rejeita valores inúteis vindos da query string
const isValid = (val) => val !== undefined && val !== null && val !== '' && val !== 'todos';
const escapeRegex = (str) => typeof str === 'string' ? str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';

export const listarAtendimentos = async (req, res) => {
  try {
    const { id, perfilAcesso } = req.usuario;
    const { 
      status, avanco,
      prioridade, nivelPrioridade,
      cliente, tipoCliente,
      area, categoriaAssunto,
      origem, atendente, dataInicio, dataFim, numeroProtocolo, prioridadeMinima, apenasHoje, busca
    } = req.query;

    const statusFiltro = status || avanco;
    const prioridadeFiltro = prioridade || nivelPrioridade;
    const clienteFiltro = cliente || tipoCliente;
    const areaFiltroRaw = area || categoriaAssunto;
    const areaFiltro = isValid(areaFiltroRaw) ? normalizarArea(areaFiltroRaw) : areaFiltroRaw;

    // ─── 1. Construção dinâmica do filtro ────────────────────────────────────
    let filtroQuery = {};

    // Por padrão exibe apenas chamados raiz (sem pai)
    // Se o usuário procurou por algo exato (como um número de protocolo), ignora isso
    if (!isValid(numeroProtocolo)) {
      filtroQuery.chamadoPai = null;
    } else {
      filtroQuery.numeroProtocolo = { $regex: new RegExp(`^${escapeRegex(numeroProtocolo.trim())}$`, 'i') };
    }

    if (isValid(statusFiltro)) {
      const sNorm = statusFiltro.trim().toLowerCase() === 'em-andamento' ? 'em andamento' : statusFiltro.trim();
      filtroQuery.avanco = { $regex: new RegExp(`^${escapeRegex(sNorm)}$`, 'i') };
    }
    
    if (prioridadeMinima === 'true') {
      filtroQuery.nivelPrioridade = { $in: ['Alta Prioridade', 'Urgente', 'Alta'] };
    } else if (isValid(prioridadeFiltro)) {
      const pNorm = normalizarPrioridade(prioridadeFiltro);
      filtroQuery.nivelPrioridade = { $regex: new RegExp(`^${escapeRegex(pNorm)}$`, 'i') };
    }

    if (isValid(clienteFiltro)) {
      // Busca parcial e case-insensitive em tipoCliente e nomeCliente (protegida contra ReDoS)
      const regexCliente = { $regex: escapeRegex(clienteFiltro), $options: 'i' };
      filtroQuery.$and = [...(filtroQuery.$and || []), {
        $or: [
          { tipoCliente: regexCliente },
          { nomeCliente: regexCliente }
        ]
      }];
    }

    if (isValid(busca)) {
      const regexBusca = { $regex: escapeRegex(busca.trim()), $options: 'i' };
      filtroQuery.$and = [...(filtroQuery.$and || []), {
        $or: [
          { numeroProtocolo: regexBusca },
          { nomeCliente: regexBusca },
          { tipoCliente: regexBusca },
          { assuntoEspecifico: regexBusca },
          { descricaoDetalhada: regexBusca }
        ]
      }];
    }

    if (apenasHoje === 'true') {
      const { startOfDay, endOfDay } = obterLimitesDiaTimezone('America/Sao_Paulo');
      filtroQuery.createdAt = { $gte: startOfDay, $lte: endOfDay };
    }

    if (isValid(origem))     filtroQuery.origem           = origem;
    if (isValid(atendente) && mongoose.Types.ObjectId.isValid(atendente)) {
      filtroQuery.atendente = atendente;
    }

    // Filtro por área (pode ser sobrescrito pela regra de segurança abaixo)
    if (isValid(areaFiltro)) filtroQuery.categoriaAssunto = areaFiltro;

    // Intervalo de datas sobre dataAtendimento
    if (isValid(dataInicio) || isValid(dataFim)) {
      filtroQuery.dataAtendimento = {};
      if (isValid(dataInicio)) {
        filtroQuery.dataAtendimento.$gte = new Date(`${dataInicio}T00:00:00.000-03:00`);
      }
      if (isValid(dataFim)) {
        filtroQuery.dataAtendimento.$lte = new Date(`${dataFim}T23:59:59.999-03:00`);
      }
    }

    // ─── 2. Regra estrita de segurança (controle de acesso por área) ─────────
    if (perfilAcesso !== 'supervisor' && perfilAcesso !== 'atendente') {
      const areaVinculada = await Area.findOne({ usuarioId: id });

      if (!areaVinculada || !areaVinculada.areas || areaVinculada.areas.length === 0) {
        return res.json([]);
      }

      const restricaoSeguranca = { categoriaAssunto: { $in: areaVinculada.areas } };

      if (isValid(areaFiltro)) {
        delete filtroQuery.categoriaAssunto;
        filtroQuery.$and = [
          ...(filtroQuery.$and || []),
          restricaoSeguranca,
          { categoriaAssunto: areaFiltro }
        ];
      } else {
        filtroQuery.categoriaAssunto = restricaoSeguranca.categoriaAssunto;
      }
    }

    // ─── 3. Execução da query com paginação ──────────────────────────────────
    console.log("================ FILTRO DA QUERY (listarAtendimentos) ================");
    console.log(JSON.stringify(filtroQuery, null, 2));
    console.log("======================================================================");

    const page  = Math.max(1, parseInt(req.query.page  || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '100', 10)));
    const skip  = (page - 1) * limit;

    const [atendimentos, total] = await Promise.all([
      Atendimento.find(filtroQuery)
        .populate('criadoPor', 'nomeCompleto email')
        .populate('atendente', 'nomeCompleto')
        .populate('comentarios.usuario', 'nomeCompleto')
        .populate('chamadoPai', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade')
        .populate('subChamados')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Atendimento.countDocuments(filtroQuery)
    ]);

    // ─── Proteção contra Referências Deletadas (Populate Null Guard) e Privacidade ───
    const atendimentosProcessados = atendimentos.map(atd => {
      const obj = atd.toObject();
      
      // Se criadoPor ou atendente (que tinha ID mas usuário foi apagado) vier nulo
      if (!obj.criadoPor) {
        obj.criadoPor = { nomeCompleto: 'Usuário Removido', email: 'removido@sistema' };
      }
      
      if (obj.comentarios && Array.isArray(obj.comentarios)) {
        obj.comentarios = obj.comentarios.filter(c => {
          if (!c.isPrivado) return true;
          const ehSupervisor = req.usuario.perfilAcesso === 'supervisor';
          const atendenteId = obj.atendente ? (obj.atendente._id ? obj.atendente._id.toString() : obj.atendente.toString()) : null;
          const ehAtendente = atendenteId === req.usuario.id;
          return ehSupervisor || ehAtendente;
        }).map(c => {
          if (!c.usuario) {
            c.usuario = { nomeCompleto: 'Usuário Removido' };
          }
          return c;
        });
      }
      
      // Normaliza caminhos de anexos para registos antigos
      if (obj.anexo) obj.anexo = limparCaminhoAnexo(obj.anexo);
      if (obj.anexos) obj.anexos = obj.anexos.map(limparCaminhoAnexo);
      if (obj.comentarios) {
        obj.comentarios = obj.comentarios.map(c => {
          if (c.anexo) c.anexo = limparCaminhoAnexo(c.anexo);
          return c;
        });
      }

      return obj;
    });

    // Garante retorno de array puro + metadados de paginação
    // Para manter retrocompatibilidade o campo "data" contém o array e "meta" contém a paginação.
    // Se o front não enviar "page", retornamos o formato antigo (array direto) para não quebrar
    // chamadas que ainda não usam paginação.
    if (req.query.page) {
      res.json({
        data: Array.isArray(atendimentosProcessados) ? atendimentosProcessados : [],
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      });
    } else {
      res.json(Array.isArray(atendimentosProcessados) ? atendimentosProcessados : []);
    }
  } catch (error) {
    console.error("ERRO AO LISTAR ATENDIMENTOS:", error);
    res.status(500).json({ message: "Erro ao carregar chamados" });
  }
};

export const getChamadosHoje = async (req, res) => {
  try {
    const { id, perfilAcesso } = req.usuario;

    // Obtém limites em fuso horário de Brasília (America/Sao_Paulo)
    const { startOfDay, endOfDay } = obterLimitesDiaTimezone('America/Sao_Paulo');

    let filtroQuery = {
      createdAt: { $gte: startOfDay, $lte: endOfDay },
      chamadoPai: null // Apenas chamados principais por padrão
    };

    // ─── Regra estrita de segurança (controlo de acesso por área) ─────────
    if (perfilAcesso !== 'supervisor' && perfilAcesso !== 'atendente') {
      const areaVinculada = await Area.findOne({ usuarioId: id });

      if (!areaVinculada || !areaVinculada.areas || areaVinculada.areas.length === 0) {
        return res.json([]);
      }

      filtroQuery.categoriaAssunto = { $in: areaVinculada.areas };
    }

    const atendimentos = await Atendimento.find(filtroQuery)
      .populate('criadoPor', 'nomeCompleto email')
      .populate('atendente', 'nomeCompleto')
      .populate('comentarios.usuario', 'nomeCompleto')
      .populate('chamadoPai', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade')
      .populate('subChamados')
      .sort({ createdAt: -1 });

    const atendimentosProcessados = atendimentos.map(atd => {
      const obj = atd.toObject();
      
      if (!obj.criadoPor) {
        obj.criadoPor = { nomeCompleto: 'Usuário Removido', email: 'removido@sistema' };
      }
      
      if (obj.comentarios && Array.isArray(obj.comentarios)) {
        obj.comentarios = obj.comentarios.filter(c => {
          if (!c.isPrivado) return true;
          const ehSupervisor = req.usuario.perfilAcesso === 'supervisor';
          const atendenteId = obj.atendente ? (obj.atendente._id ? obj.atendente._id.toString() : obj.atendente.toString()) : null;
          const ehAtendente = atendenteId === req.usuario.id;
          return ehSupervisor || ehAtendente;
        }).map(c => {
          if (!c.usuario) {
            c.usuario = { nomeCompleto: 'Usuário Removido' };
          }
          return c;
        });
      }
      
      if (obj.anexo) obj.anexo = limparCaminhoAnexo(obj.anexo);
      if (obj.anexos) obj.anexos = obj.anexos.map(limparCaminhoAnexo);
      if (obj.comentarios) {
        obj.comentarios = obj.comentarios.map(c => {
          if (c.anexo) c.anexo = limparCaminhoAnexo(c.anexo);
          return c;
        });
      }

      return obj;
    });

    res.json(Array.isArray(atendimentosProcessados) ? atendimentosProcessados : []);
  } catch (error) {
    console.error("ERRO AO LISTAR ATENDIMENTOS DE HOJE:", error);
    res.status(500).json({ message: "Erro ao carregar chamados de hoje" });
  }
};

export const buscarAtendimento = async (req, res) => {
  try {
    const atendimento = await Atendimento.findById(req.params.id)
      .populate('criadoPor', 'nomeCompleto')
      .populate('atendente', 'nomeCompleto')
      .populate('comentarios.usuario', 'nomeCompleto')
      .populate('chamadoPai', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade')
      .populate('subChamados', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade');
    if (!atendimento) return res.status(404).json({ message: "Não encontrado" });

    // Restrição estrita de área para perfis departamentais
    if (req.usuario?.perfilAcesso !== 'supervisor' && req.usuario?.perfilAcesso !== 'atendente') {
      const areaVinculada = await Area.findOne({ usuarioId: req.usuario.id });
      const areasPermitidas = areaVinculada?.areas || [];
      if (!areasPermitidas.includes(atendimento.categoriaAssunto)) {
        return res.status(403).json({ message: "Acesso negado. Você não tem permissão para visualizar chamados desta área." });
      }
    }

    const atdObj = atendimento.toObject();

    console.log(`[GET /atendimentos/${req.params.id}] Buscando detalhes do chamado. Filtros de privacidade sendo aplicados.`);

    if (atdObj.comentarios && Array.isArray(atdObj.comentarios)) {
      atdObj.comentarios = atdObj.comentarios.filter(c => {
        if (!c.isPrivado) return true;
        const ehSupervisor = req.usuario.perfilAcesso === 'supervisor';
        const atendenteId = atdObj.atendente ? (atdObj.atendente._id ? atdObj.atendente._id.toString() : atdObj.atendente.toString()) : null;
        const ehAtendente = atendenteId === req.usuario.id;
        return ehSupervisor || ehAtendente;
      });
    }

    // Normaliza caminhos de anexos para registos antigos
    if (atdObj.anexo) atdObj.anexo = limparCaminhoAnexo(atdObj.anexo);
    if (atdObj.anexos) atdObj.anexos = atdObj.anexos.map(limparCaminhoAnexo);
    if (atdObj.comentarios) {
      atdObj.comentarios = atdObj.comentarios.map(c => {
        if (c.anexo) c.anexo = limparCaminhoAnexo(c.anexo);
        return c;
      });
    }

    res.json(atdObj);
  } catch (error) {
    res.status(500).json({ message: "Erro ao buscar", error });
  }
};

export const deletarAtendimento = async (req, res) => {
  try {
    if (req.usuario.perfilAcesso !== 'supervisor') return res.status(403).json({ message: "Acesso negado." });
    const { id } = req.params;
    
    const chamado = await Atendimento.findById(id);
    if (!chamado) return res.status(404).json({ message: "Chamado não encontrado" });

    // 1. Se tiver sub-chamados, deleta todos eles (Cascata)
    if (chamado.subChamados && chamado.subChamados.length > 0) {
      await Atendimento.deleteMany({ _id: { $in: chamado.subChamados } });
    }

    // 2. Se este chamado for um sub-chamado, remove a referência dele no pai
    if (chamado.chamadoPai) {
      await Atendimento.findByIdAndUpdate(chamado.chamadoPai, {
        $pull: { subChamados: id }
      });
    }

    // 3. Deleta o chamado principal
    await Atendimento.findByIdAndDelete(id);

    // 🔔 Socket.io: Notifica todos os clientes que o chamado foi excluído
    emitToAll('chamado:deletado', { id, subChamados: chamado.subChamados || [] });
    
    res.json({ message: "Chamado deletado com sucesso" });
  } catch (error) {
    console.error("ERRO AO EXCLUIR ATENDIMENTO:", error);
    res.status(500).json({ message: "Erro ao deletar chamado" });
  }
};

export const adicionarComentario = async (req, res) => {
  try {
    const { id } = req.params;
    const { mensagem, isPrivado } = req.body;

    if (!mensagem && !req.file && (!req.files || req.files.length === 0)) {
      return res.status(400).json({ message: "É necessário enviar uma mensagem ou um anexo." });
    }

    const novoComentario = {
      usuario: req.usuario.id,
      mensagem: mensagem || "Anexo enviado",
      isPrivado: isPrivado === true || isPrivado === 'true'
    };

    // Suporta req.files (array) e req.file (single) para compatibilidade
    const primeiroArquivo = (req.files && req.files.length > 0) ? req.files[0] : req.file;
    if (primeiroArquivo) {
      novoComentario.anexo = getFileInfo(primeiroArquivo);
    } else if (req.body.anexo) {
      novoComentario.anexo = limparCaminhoAnexo(req.body.anexo);
    }

    const atendimentoAtualizado = await Atendimento.findByIdAndUpdate(
      id,
      {
        $push: { comentarios: novoComentario }
      },
      { new: true }
    )
      .populate('criadoPor', 'nomeCompleto')
      .populate('atendente', 'nomeCompleto')
      .populate('comentarios.usuario', 'nomeCompleto')
      .populate('chamadoPai', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade')
      .populate('subChamados', 'numeroProtocolo assuntoEspecifico avanco nivelPrioridade');

    if (!atendimentoAtualizado) {
      return res.status(404).json({ message: "Chamado não encontrado" });
    }

    // Normaliza anexos nos comentários
    const atdObj = atendimentoAtualizado.toObject();
    if (atdObj.anexo) atdObj.anexo = limparCaminhoAnexo(atdObj.anexo);
    if (atdObj.anexos) atdObj.anexos = atdObj.anexos.map(limparCaminhoAnexo);
    if (Array.isArray(atdObj.comentarios)) {
      atdObj.comentarios = atdObj.comentarios.map(c => {
        if (c.anexo) c.anexo = limparCaminhoAnexo(c.anexo);
        return c;
      });
    }

    // 🔔 Socket.io: Não vaza comentários privados no broadcast público
    if (novoComentario.isPrivado) {
      const publico = { ...atdObj, comentarios: atdObj.comentarios.filter(c => !c.isPrivado) };
      emitToAll('chamado:atualizado', publico);
      // Envia versão completa apenas para o atendente responsável e supervisores
      const atdRespId = atdObj.atendente ? (atdObj.atendente._id || atdObj.atendente).toString() : null;
      if (atdRespId) emitToRoom(`user:${atdRespId}`, 'chamado:atualizado', atdObj);
      const supervisores = await Usuario.find({ perfilAcesso: 'supervisor' }).select('_id');
      for (const sup of supervisores) {
        emitToRoom(`user:${sup._id}`, 'chamado:atualizado', atdObj);
      }
    } else {
      emitToAll('chamado:atualizado', atdObj);
    }

    // Identifica o autor do comentário
    let nomeAutor = 'Colega de equipe';
    try {
      const u = await Usuario.findById(req.usuario.id).select('nomeCompleto');
      if (u) nomeAutor = u.nomeCompleto;
    } catch (e) { /* silencioso */ }

    const trechoComentario = novoComentario.mensagem.length > 60 
      ? novoComentario.mensagem.slice(0, 60) + '...' 
      : novoComentario.mensagem;

    const notifComentario = {
      id: `com-${atendimentoAtualizado._id}-${Date.now()}`,
      tipo: 'novo_comentario',
      titulo: `Novo Comentário em #${atendimentoAtualizado.numeroProtocolo}`,
      mensagem: `${nomeAutor}: "${trechoComentario}"`,
      autor: nomeAutor,
      chamadoId: atendimentoAtualizado._id,
      numeroProtocolo: atendimentoAtualizado.numeroProtocolo,
      nomeCliente: atendimentoAtualizado.nomeCliente || atendimentoAtualizado.tipoCliente,
      assunto: atendimentoAtualizado.assuntoEspecifico || atendimentoAtualizado.categoriaAssunto,
      prioridade: atendimentoAtualizado.nivelPrioridade,
      status: atendimentoAtualizado.avanco,
      timestamp: new Date().toISOString(),
      lida: false
    };

    // Notifica atendente e criador (exceto quem comentou)
    const atendenteId = atendimentoAtualizado.atendente ? (atendimentoAtualizado.atendente._id ? atendimentoAtualizado.atendente._id.toString() : atendimentoAtualizado.atendente.toString()) : null;
    const criadorId = atendimentoAtualizado.criadoPor ? (atendimentoAtualizado.criadoPor._id ? atendimentoAtualizado.criadoPor._id.toString() : atendimentoAtualizado.criadoPor.toString()) : null;

    if (atendenteId && atendenteId !== req.usuario.id.toString()) {
      emitToRoom(`user:${atendenteId}`, 'notificacao:nova', notifComentario);
    }
    if (criadorId && criadorId !== req.usuario.id.toString() && criadorId !== atendenteId) {
      emitToRoom(`user:${criadorId}`, 'notificacao:nova', notifComentario);
    }

    // Respeita privacidade para quem está recebendo a resposta
    atdObj.comentarios = filtrarComentariosPrivados(atdObj, req.usuario);
    res.status(201).json(atdObj);
  } catch (error) {
    res.status(500).json({ message: "Erro ao adicionar comentário", error });
  }
};

export const obterEstatisticas = async (req, res) => {
  try {
    const matchFiltro = { chamadoPai: null };
    if (req.usuario?.perfilAcesso !== 'supervisor' && req.usuario?.perfilAcesso !== 'atendente') {
      const areaVinculada = await Area.findOne({ usuarioId: req.usuario.id });
      const areasPermitidas = areaVinculada?.areas || [];
      matchFiltro.categoriaAssunto = { $in: areasPermitidas };
    }

    const [estatisticasStatus, estatisticasArea, estatisticasPrioridade, estatisticasAtendentes] = await Promise.all([
      Atendimento.aggregate([
        { $match: matchFiltro },
        { $group: { _id: "$avanco", total: { $sum: 1 } } }
      ]),
      Atendimento.aggregate([
        { $match: matchFiltro },
        { $group: { _id: "$categoriaAssunto", total: { $sum: 1 } } }
      ]),
      Atendimento.aggregate([
        { $match: matchFiltro },
        { $group: { _id: "$nivelPrioridade", total: { $sum: 1 } } }
      ]),
      Atendimento.aggregate([
        { $match: matchFiltro },
        {
          $group: {
            _id: "$atendente",
            total: { $sum: 1 },
            abertos: { $sum: { $cond: [{ $eq: ["$avanco", "aberto"] }, 1, 0] } },
            emAndamento: { $sum: { $cond: [{ $eq: ["$avanco", "em andamento"] }, 1, 0] } },
            concluidos: { $sum: { $cond: [{ $in: ["$avanco", ["concluido", "encerrado"]] }, 1, 0] } },
            atrasados: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $not: { $in: ["$avanco", ["concluido", "encerrado"]] } },
                      { $ne: ["$dataLimite", null] },
                      { $lt: ["$dataLimite", new Date()] }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          }
        },
        {
          $lookup: {
            from: "usuarios",
            localField: "_id",
            foreignField: "_id",
            as: "usuarioInfo"
          }
        },
        {
          $project: {
            _id: 1,
            nome: { $ifNull: [{ $arrayElemAt: ["$usuarioInfo.nomeCompleto", 0] }, "Não atribuído"] },
            foto: { $ifNull: [{ $arrayElemAt: ["$usuarioInfo.fotoPerfil", 0] }, ""] },
            total: 1,
            abertos: 1,
            emAndamento: 1,
            concluidos: 1,
            atrasados: 1
          }
        },
        { $sort: { total: -1 } }
      ])
    ]);

    const { startOfDay, endOfDay } = obterLimitesDiaTimezone('America/Sao_Paulo');
    const [atrasados, venceHoje] = await Promise.all([
      Atendimento.countDocuments({
        ...matchFiltro,
        avanco: { $nin: ['concluido', 'encerrado'] },
        dataLimite: { $lt: new Date() }
      }),
      Atendimento.countDocuments({
        ...matchFiltro,
        avanco: { $nin: ['concluido', 'encerrado'] },
        dataLimite: { $gte: startOfDay, $lte: endOfDay }
      })
    ]);

    const porStatus = estatisticasStatus.map(s => ({ status: s._id, total: s.total }));
    const porArea = estatisticasArea.map(a => ({ area: a._id, total: a.total }));
    const porPrioridade = estatisticasPrioridade.map(p => ({ prioridade: p._id, total: p.total }));

    const chamadosPorStatus = {};
    for (const s of porStatus) {
      if (s.status) chamadosPorStatus[s.status] = s.total;
    }

    const chamadosPorArea = {};
    for (const a of porArea) {
      if (a.area) chamadosPorArea[a.area] = a.total;
    }

    const chamadosPorPrioridade = {};
    for (const p of porPrioridade) {
      if (p.prioridade) chamadosPorPrioridade[p.prioridade] = p.total;
    }

    res.json({
      porStatus,
      porArea,
      porPrioridade,
      chamadosPorStatus,
      chamadosPorArea,
      chamadosPorPrioridade,
      atrasados,
      venceHoje,
      desempenhoAtendentes: estatisticasAtendentes
    });

  } catch (error) {
    console.error("ERRO AO OBTER ESTATÍSTICAS:", error);
    res.status(500).json({ message: "Erro ao gerar estatísticas", error });
  }
};