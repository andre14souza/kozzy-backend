import mongoose from "mongoose";
import MensagemChat from "../models/MensagemChat.js";
import GrupoChat from "../models/GrupoChat.js";
import { Usuario } from "../models/Usuario.js";
import { emitToRoom, emitToAll } from "../socketManager.js";
import { getFileInfo } from "../middleware/upload.js";

// Helper: Limpa caminhos de arquivos
const limparCaminhoAnexo = (anexo) => {
  if (!anexo || !anexo.caminho) return anexo;
  if (anexo.caminho.startsWith('http') || (anexo.url && anexo.url.startsWith('http'))) return anexo;
  const nomeArquivo = anexo.caminho.split(/[\\/]/).pop();
  anexo.caminho = `/uploads/${nomeArquivo}`;
  anexo.url = `/uploads/${nomeArquivo}`;
  return anexo;
};

const isAdminOuSupervisor = (grupo, usuario) => {
  if (!grupo || !usuario) return false;
  if (usuario.perfilAcesso === 'supervisor') return true;
  return (grupo.admins || []).some(a => (a._id || a).toString() === usuario.id.toString());
};

const isMembroGrupo = (grupo, usuarioId) => {
  if (!grupo || !usuarioId) return false;
  return (grupo.membros || []).some(m => (m._id || m).toString() === usuarioId.toString());
};

/**
 * Lista todos os usuários disponíveis para chat na plataforma
 */
export const listarUsuariosChat = async (req, res) => {
  try {
    const usuarioLogadoId = req.usuario.id;
    const usuarios = await Usuario.find({ _id: { $ne: usuarioLogadoId } })
      .select("_id nomeCompleto email perfilAcesso fotoPerfil cargo departamento statusPresenca")
      .sort({ nomeCompleto: 1 });

    res.json(usuarios);
  } catch (error) {
    console.error("Erro ao listar usuários para chat:", error);
    res.status(500).json({ message: "Erro ao listar usuários", error });
  }
};

/**
 * Helper: monta resumo de grupos do usuário logado com última mensagem e contagem de não lidas
 */
const obterGruposComResumo = async (usuarioId, ehSupervisor = false) => {
  const userObjId = new mongoose.Types.ObjectId(usuarioId);
  const filtroGrupo = ehSupervisor
    ? { ativo: true, $or: [{ membros: userObjId }, { criadoPor: userObjId }] }
    : { ativo: true, membros: userObjId };

  const grupos = await GrupoChat.find(filtroGrupo)
    .populate("membros", "_id nomeCompleto email perfilAcesso fotoPerfil cargo departamento statusPresenca")
    .populate("admins", "_id nomeCompleto")
    .populate("criadoPor", "_id nomeCompleto")
    .sort({ updatedAt: -1 });

  const resultados = await Promise.all(grupos.map(async (g) => {
    const ultimaMsg = await MensagemChat.findOne({ tipoCanal: 'grupo', grupo: g._id })
      .populate("remetente", "_id nomeCompleto fotoPerfil")
      .populate("chamado", "_id numeroProtocolo")
      .sort({ createdAt: -1 });

    const naoLidas = await MensagemChat.countDocuments({
      tipoCanal: 'grupo',
      grupo: g._id,
      remetente: { $ne: userObjId },
      lidaPor: { $ne: userObjId }
    });

    const obj = g.toObject();
    return {
      ...obj,
      tipo: 'grupo',
      ultimaMensagem: ultimaMsg ? {
        texto: ultimaMsg.texto || (ultimaMsg.chamado ? `Chamado #${ultimaMsg.chamado.numeroProtocolo}` : 'Anexo'),
        autor: ultimaMsg.remetente?.nomeCompleto || 'Membro',
        data: ultimaMsg.createdAt
      } : null,
      naoLidas
    };
  }));

  return resultados;
};

/**
 * Lista resumo de conversas do usuário logado (canal geral + grupos + contatos recentes + não lidas)
 */
export const listarConversas = async (req, res) => {
  try {
    const usuarioId = new mongoose.Types.ObjectId(req.usuario.id);

    // 1. Mensagens diretas em que o usuário participou
    const mensagens = await MensagemChat.find({
      tipoCanal: 'direto',
      $or: [
        { remetente: usuarioId },
        { destinatario: usuarioId }
      ]
    })
      .populate("remetente", "_id nomeCompleto fotoPerfil cargo departamento statusPresenca perfilAcesso")
      .populate("destinatario", "_id nomeCompleto fotoPerfil cargo departamento statusPresenca perfilAcesso")
      .populate("chamado", "_id numeroProtocolo nomeCliente assuntoEspecifico nivelPrioridade avanco")
      .sort({ createdAt: -1 });

    const conversasMap = new Map();

    for (const msg of mensagens) {
      if (!msg.remetente) continue;
      const outroUsuario = msg.remetente._id.toString() === usuarioId.toString()
        ? msg.destinatario
        : msg.remetente;

      if (!outroUsuario || !outroUsuario._id) continue;
      const outroId = outroUsuario._id.toString();

      if (!conversasMap.has(outroId)) {
        conversasMap.set(outroId, {
          contato: outroUsuario,
          ultimaMensagem: {
            texto: msg.texto || (msg.chamado ? `Chamado #${msg.chamado.numeroProtocolo}` : 'Anexo'),
            data: msg.createdAt,
            remetenteId: msg.remetente._id,
            lida: msg.lida
          },
          naoLidas: 0
        });
      }

      if (msg.destinatario && msg.destinatario._id.toString() === usuarioId.toString() && !msg.lida) {
        conversasMap.get(outroId).naoLidas += 1;
      }
    }

    // 2. Informações do Canal Geral
    const ultimaMensagemGeral = await MensagemChat.findOne({ tipoCanal: 'geral' })
      .populate("remetente", "_id nomeCompleto fotoPerfil")
      .populate("chamado", "_id numeroProtocolo")
      .sort({ createdAt: -1 });

    const totalNaoLidasGeral = await MensagemChat.countDocuments({
      tipoCanal: 'geral',
      remetente: { $ne: usuarioId },
      lidaPor: { $ne: usuarioId }
    });

    // 3. Grupos do usuário
    const grupos = await obterGruposComResumo(req.usuario.id, req.usuario.perfilAcesso === 'supervisor');

    res.json({
      canalGeral: {
        id: 'geral',
        nome: 'Canal Geral da Equipe',
        tipo: 'geral',
        ultimaMensagem: ultimaMensagemGeral ? {
          texto: ultimaMensagemGeral.texto || (ultimaMensagemGeral.chamado ? `Chamado #${ultimaMensagemGeral.chamado.numeroProtocolo}` : 'Anexo'),
          autor: ultimaMensagemGeral.remetente?.nomeCompleto || 'Equipe',
          data: ultimaMensagemGeral.createdAt
        } : null,
        naoLidas: totalNaoLidasGeral
      },
      grupos,
      conversas: Array.from(conversasMap.values())
    });
  } catch (error) {
    console.error("Erro ao listar conversas:", error);
    res.status(500).json({ message: "Erro ao listar conversas", error });
  }
};

/**
 * Lista grupos do chat do usuário logado
 */
export const listarGrupos = async (req, res) => {
  try {
    const grupos = await obterGruposComResumo(req.usuario.id, req.usuario.perfilAcesso === 'supervisor');
    res.json(grupos);
  } catch (error) {
    console.error("Erro ao listar grupos:", error);
    res.status(500).json({ message: "Erro ao listar grupos", error });
  }
};

/**
 * Cria um novo grupo de chat
 */
export const criarGrupo = async (req, res) => {
  try {
    const { nome, descricao, icone, cor, departamento, membros } = req.body;

    if (!nome || !nome.trim()) {
      return res.status(400).json({ message: "O nome do grupo é obrigatório." });
    }

    const criadorId = req.usuario.id.toString();
    const membrosValidos = Array.isArray(membros)
      ? membros.filter(m => mongoose.Types.ObjectId.isValid(m)).map(m => m.toString())
      : [];

    const membrosSet = new Set([criadorId, ...membrosValidos]);

    const novoGrupo = new GrupoChat({
      nome: nome.trim(),
      descricao: (descricao || "").trim(),
      icone: icone || "💬",
      cor: cor || "#3b82f6",
      departamento: (departamento || "").trim(),
      criadoPor: criadorId,
      membros: Array.from(membrosSet),
      admins: [criadorId]
    });

    await novoGrupo.save();

    const populado = await GrupoChat.findById(novoGrupo._id)
      .populate("membros", "_id nomeCompleto email perfilAcesso fotoPerfil cargo departamento statusPresenca")
      .populate("admins", "_id nomeCompleto")
      .populate("criadoPor", "_id nomeCompleto");

    const nomeCriador = populado.criadoPor?.nomeCompleto || "Colega";
    const grupoResumo = { ...populado.toObject(), tipo: 'grupo', ultimaMensagem: null, naoLidas: 0 };

    // Notifica todos os membros via Socket.io
    for (const membroId of membrosSet) {
      emitToRoom(`user:${membroId}`, 'chat:grupo_criado', grupoResumo);
      if (membroId !== criadorId) {
        emitToRoom(`user:${membroId}`, 'notificacao:nova', {
          id: `grp-${populado._id}-${Date.now()}`,
          tipo: 'mensagem_chat',
          titulo: `Novo grupo: ${populado.nome}`,
          mensagem: `${nomeCriador} adicionou você ao grupo "${populado.nome}".`,
          autor: nomeCriador,
          chatOrigem: 'grupo',
          grupoId: populado._id,
          timestamp: new Date().toISOString(),
          lida: false
        });
      }
    }

    res.status(201).json(grupoResumo);
  } catch (error) {
    console.error("Erro ao criar grupo:", error);
    res.status(500).json({ message: "Erro ao criar grupo de chat", error });
  }
};

/**
 * Atualiza informações de um grupo (nome, descrição, ícone, cor, membros)
 */
export const atualizarGrupo = async (req, res) => {
  try {
    const { grupoId } = req.params;
    const grupo = await GrupoChat.findById(grupoId);
    if (!grupo || !grupo.ativo) {
      return res.status(404).json({ message: "Grupo não encontrado." });
    }

    if (!isAdminOuSupervisor(grupo, req.usuario)) {
      return res.status(403).json({ message: "Apenas administradores do grupo ou supervisores podem editá-lo." });
    }

    const { nome, descricao, icone, cor, departamento, membros } = req.body;
    if (nome !== undefined && nome.trim()) grupo.nome = nome.trim();
    if (descricao !== undefined) grupo.descricao = descricao.trim();
    if (icone !== undefined) grupo.icone = icone;
    if (cor !== undefined) grupo.cor = cor;
    if (departamento !== undefined) grupo.departamento = departamento;

    if (Array.isArray(membros)) {
      const criadorId = grupo.criadoPor.toString();
      const validos = new Set([
        criadorId,
        ...membros.filter(m => mongoose.Types.ObjectId.isValid(m)).map(m => m.toString())
      ]);
      grupo.membros = Array.from(validos);
    }

    await grupo.save();

    const populado = await GrupoChat.findById(grupo._id)
      .populate("membros", "_id nomeCompleto email perfilAcesso fotoPerfil cargo departamento statusPresenca")
      .populate("admins", "_id nomeCompleto")
      .populate("criadoPor", "_id nomeCompleto");

    const grupoObj = { ...populado.toObject(), tipo: 'grupo' };
    emitToRoom(`chat:grupo:${grupo._id}`, 'chat:grupo_atualizado', grupoObj);
    for (const m of populado.membros) {
      emitToRoom(`user:${m._id}`, 'chat:grupo_atualizado', grupoObj);
    }

    res.json(grupoObj);
  } catch (error) {
    console.error("Erro ao atualizar grupo:", error);
    res.status(500).json({ message: "Erro ao atualizar grupo", error });
  }
};

/**
 * Adiciona membros a um grupo existente
 */
export const adicionarMembrosGrupo = async (req, res) => {
  try {
    const { grupoId } = req.params;
    const { membros } = req.body;

    if (!Array.isArray(membros) || membros.length === 0) {
      return res.status(400).json({ message: "Informe os membros a adicionar." });
    }

    const grupo = await GrupoChat.findById(grupoId);
    if (!grupo || !grupo.ativo) {
      return res.status(404).json({ message: "Grupo não encontrado." });
    }

    if (!isAdminOuSupervisor(grupo, req.usuario)) {
      return res.status(403).json({ message: "Apenas administradores do grupo ou supervisores podem adicionar membros." });
    }

    const atuais = new Set(grupo.membros.map(m => m.toString()));
    const novosIds = [];
    for (const mId of membros) {
      if (mongoose.Types.ObjectId.isValid(mId) && !atuais.has(mId.toString())) {
        grupo.membros.push(mId);
        atuais.add(mId.toString());
        novosIds.push(mId.toString());
      }
    }

    await grupo.save();

    const populado = await GrupoChat.findById(grupo._id)
      .populate("membros", "_id nomeCompleto email perfilAcesso fotoPerfil cargo departamento statusPresenca")
      .populate("admins", "_id nomeCompleto")
      .populate("criadoPor", "_id nomeCompleto");

    const grupoObj = { ...populado.toObject(), tipo: 'grupo' };
    emitToRoom(`chat:grupo:${grupo._id}`, 'chat:grupo_atualizado', grupoObj);

    const nomeAutor = req.usuario?.nomeCompleto || 'Administrador';
    for (const novoId of novosIds) {
      emitToRoom(`user:${novoId}`, 'chat:grupo_criado', grupoObj);
      emitToRoom(`user:${novoId}`, 'notificacao:nova', {
        id: `grp-add-${grupo._id}-${novoId}-${Date.now()}`,
        tipo: 'mensagem_chat',
        titulo: `Adicionado ao grupo ${grupo.nome}`,
        mensagem: `${nomeAutor} adicionou você ao grupo "${grupo.nome}".`,
        chatOrigem: 'grupo',
        grupoId: grupo._id,
        timestamp: new Date().toISOString(),
        lida: false
      });
    }

    res.json(grupoObj);
  } catch (error) {
    console.error("Erro ao adicionar membros ao grupo:", error);
    res.status(500).json({ message: "Erro ao adicionar membros", error });
  }
};

/**
 * Remove membro de um grupo (ou o próprio usuário sai do grupo)
 */
export const removerMembroGrupo = async (req, res) => {
  try {
    const { grupoId, usuarioId } = req.params;
    const grupo = await GrupoChat.findById(grupoId);
    if (!grupo || !grupo.ativo) {
      return res.status(404).json({ message: "Grupo não encontrado." });
    }

    const estaSaindo = req.usuario.id.toString() === usuarioId.toString();
    if (!estaSaindo && !isAdminOuSupervisor(grupo, req.usuario)) {
      return res.status(403).json({ message: "Apenas administradores do grupo ou supervisores podem remover membros." });
    }

    grupo.membros = grupo.membros.filter(m => m.toString() !== usuarioId.toString());
    grupo.admins = grupo.admins.filter(a => a.toString() !== usuarioId.toString());

    // Garante que sempre reste um admin se ainda houver membros
    if (grupo.admins.length === 0 && grupo.membros.length > 0) {
      grupo.admins.push(grupo.membros[0]);
    }

    // Se ficou vazio, desativa
    if (grupo.membros.length === 0) {
      grupo.ativo = false;
    }

    await grupo.save();

    emitToRoom(`user:${usuarioId}`, 'chat:grupo_removido', { grupoId: grupo._id.toString() });

    const populado = await GrupoChat.findById(grupo._id)
      .populate("membros", "_id nomeCompleto email perfilAcesso fotoPerfil cargo departamento statusPresenca")
      .populate("admins", "_id nomeCompleto")
      .populate("criadoPor", "_id nomeCompleto");

    const grupoObj = { ...populado.toObject(), tipo: 'grupo' };
    emitToRoom(`chat:grupo:${grupo._id}`, 'chat:grupo_atualizado', grupoObj);

    res.json({ message: estaSaindo ? "Você saiu do grupo." : "Membro removido do grupo.", grupo: grupoObj });
  } catch (error) {
    console.error("Erro ao remover membro do grupo:", error);
    res.status(500).json({ message: "Erro ao remover membro", error });
  }
};

/**
 * Exclui (desativa) um grupo de chat
 */
export const excluirGrupo = async (req, res) => {
  try {
    const { grupoId } = req.params;
    const grupo = await GrupoChat.findById(grupoId);
    if (!grupo || !grupo.ativo) {
      return res.status(404).json({ message: "Grupo não encontrado." });
    }

    if (!isAdminOuSupervisor(grupo, req.usuario)) {
      return res.status(403).json({ message: "Apenas administradores do grupo ou supervisores podem excluir este grupo." });
    }

    grupo.ativo = false;
    await grupo.save();

    for (const mId of grupo.membros) {
      emitToRoom(`user:${mId}`, 'chat:grupo_removido', { grupoId: grupo._id.toString() });
    }

    res.json({ message: "Grupo excluído com sucesso." });
  } catch (error) {
    console.error("Erro ao excluir grupo:", error);
    res.status(500).json({ message: "Erro ao excluir grupo", error });
  }
};

/**
 * Lista histórico de mensagens (direto, canal geral ou grupo)
 * Para grupos, aceita contatoId no formato "grupo:<id>"
 */
export const listarMensagens = async (req, res) => {
  try {
    const { contatoId } = req.params;
    const usuarioId = req.usuario.id;

    let filtro = {};

    if (contatoId === 'geral') {
      filtro = { tipoCanal: 'geral' };
    } else if (contatoId.startsWith('grupo:')) {
      const grupoId = contatoId.replace('grupo:', '');
      if (!mongoose.Types.ObjectId.isValid(grupoId)) {
        return res.status(400).json({ message: "ID de grupo inválido." });
      }
      const grupo = await GrupoChat.findById(grupoId);
      if (!grupo || !grupo.ativo) {
        return res.status(404).json({ message: "Grupo não encontrado." });
      }
      if (req.usuario.perfilAcesso !== 'supervisor' && !isMembroGrupo(grupo, usuarioId)) {
        return res.status(403).json({ message: "Você não faz parte deste grupo." });
      }
      filtro = { tipoCanal: 'grupo', grupo: grupoId };
    } else {
      if (!mongoose.Types.ObjectId.isValid(contatoId)) {
        return res.status(400).json({ message: "ID de contato inválido." });
      }
      filtro = {
        tipoCanal: 'direto',
        $or: [
          { remetente: usuarioId, destinatario: contatoId },
          { remetente: contatoId, destinatario: usuarioId }
        ]
      };
    }

    const mensagens = await MensagemChat.find(filtro)
      .populate("remetente", "_id nomeCompleto email fotoPerfil cargo departamento perfilAcesso")
      .populate("destinatario", "_id nomeCompleto email fotoPerfil cargo")
      .populate("chamado", "_id numeroProtocolo tipoCliente nomeCliente categoriaAssunto assuntoEspecifico nivelPrioridade avanco dataAtendimento hora descricaoDetalhada solucao")
      .sort({ createdAt: 1 })
      .limit(200);

    const mensagensProcessadas = mensagens.map(msg => {
      const obj = msg.toObject();
      if (obj.anexos && Array.isArray(obj.anexos)) {
        obj.anexos = obj.anexos.map(limparCaminhoAnexo);
      }
      return obj;
    });

    res.json(mensagensProcessadas);
  } catch (error) {
    console.error("Erro ao listar mensagens:", error);
    res.status(500).json({ message: "Erro ao listar mensagens", error });
  }
};

/**
 * Envia uma mensagem no chat (direta, canal geral ou grupo; suporta chamado e anexos)
 */
export const enviarMensagem = async (req, res) => {
  try {
    const remetenteId = req.usuario.id;
    const { destinatario, tipoCanal, grupoId, texto, chamadoId } = req.body;

    const isGeral = tipoCanal === 'geral' || destinatario === 'geral';
    const isGrupo = tipoCanal === 'grupo' || (!!grupoId && !isGeral);

    let grupoDoc = null;
    if (isGrupo) {
      if (!grupoId || !mongoose.Types.ObjectId.isValid(grupoId)) {
        return res.status(400).json({ message: "Grupo não informado ou inválido." });
      }
      grupoDoc = await GrupoChat.findById(grupoId);
      if (!grupoDoc || !grupoDoc.ativo) {
        return res.status(404).json({ message: "Grupo não encontrado." });
      }
      if (req.usuario.perfilAcesso !== 'supervisor' && !isMembroGrupo(grupoDoc, remetenteId)) {
        return res.status(403).json({ message: "Você não faz parte deste grupo." });
      }
    } else if (!isGeral && !destinatario) {
      return res.status(400).json({ message: "Destinatário não informado." });
    }

    if (!texto && !chamadoId && (!req.files || req.files.length === 0) && !req.file) {
      return res.status(400).json({ message: "Mensagem vazia." });
    }

    const anexos = [];
    const arquivos = req.files && req.files.length > 0 ? req.files : (req.file ? [req.file] : []);
    for (const arq of arquivos) {
      anexos.push(limparCaminhoAnexo(getFileInfo(arq)));
    }

    const novaMensagem = new MensagemChat({
      remetente: remetenteId,
      destinatario: (isGeral || isGrupo) ? null : destinatario,
      grupo: isGrupo ? grupoId : null,
      tipoCanal: isGrupo ? 'grupo' : (isGeral ? 'geral' : 'direto'),
      texto: texto || '',
      chamado: chamadoId || null,
      anexos: anexos,
      lida: false,
      lidaPor: (isGeral || isGrupo) ? [remetenteId] : []
    });

    await novaMensagem.save();

    if (isGrupo && grupoDoc) {
      grupoDoc.updatedAt = new Date();
      await grupoDoc.save();
    }

    const populada = await MensagemChat.findById(novaMensagem._id)
      .populate("remetente", "_id nomeCompleto email fotoPerfil cargo departamento perfilAcesso")
      .populate("destinatario", "_id nomeCompleto email fotoPerfil cargo")
      .populate("chamado", "_id numeroProtocolo tipoCliente nomeCliente categoriaAssunto assuntoEspecifico nivelPrioridade avanco dataAtendimento hora descricaoDetalhada solucao");

    const nomeRemetente = populada.remetente?.nomeCompleto || "Colega de equipe";
    const fotoRemetente = populada.remetente?.fotoPerfil || "";

    if (isGeral) {
      emitToRoom('chat:geral', 'chat:mensagem_recebida', populada);
      emitToAll('notificacao:nova', {
        id: `chat-${populada._id}`,
        tipo: populada.chamado ? 'chamado_compartilhado' : 'mensagem_chat',
        titulo: populada.chamado ? 'Chamado compartilhado no Canal Geral' : 'Nova mensagem no Canal Geral',
        mensagem: populada.chamado
          ? `${nomeRemetente} compartilhou o chamado #${populada.chamado.numeroProtocolo} (${populada.chamado.assuntoEspecifico || populada.chamado.categoriaAssunto})`
          : `${nomeRemetente}: ${populada.texto ? populada.texto.slice(0, 60) : '📎 Anexo enviado'}`,
        autor: nomeRemetente,
        fotoAutor: fotoRemetente,
        chamadoId: populada.chamado?._id || null,
        numeroProtocolo: populada.chamado?.numeroProtocolo || null,
        nomeCliente: populada.chamado?.nomeCliente || null,
        assunto: populada.chamado?.assuntoEspecifico || null,
        prioridade: populada.chamado?.nivelPrioridade || null,
        status: populada.chamado?.avanco || null,
        chatOrigem: 'geral',
        timestamp: new Date().toISOString(),
        lida: false
      });
    } else if (isGrupo && grupoDoc) {
      emitToRoom(`chat:grupo:${grupoId}`, 'chat:mensagem_recebida', populada);
      for (const mId of grupoDoc.membros) {
        const mStr = mId.toString();
        emitToRoom(`user:${mStr}`, 'chat:mensagem_recebida', populada);
        if (mStr !== remetenteId.toString()) {
          emitToRoom(`user:${mStr}`, 'notificacao:nova', {
            id: `chat-grp-${populada._id}`,
            tipo: populada.chamado ? 'chamado_compartilhado' : 'mensagem_chat',
            titulo: `${grupoDoc.icone || '💬'} ${grupoDoc.nome}`,
            mensagem: populada.chamado
              ? `${nomeRemetente} compartilhou #${populada.chamado.numeroProtocolo} em ${grupoDoc.nome}`
              : `${nomeRemetente}: ${populada.texto ? populada.texto.slice(0, 60) : '📎 Anexo enviado'}`,
            autor: nomeRemetente,
            fotoAutor: fotoRemetente,
            chamadoId: populada.chamado?._id || null,
            numeroProtocolo: populada.chamado?.numeroProtocolo || null,
            nomeCliente: populada.chamado?.nomeCliente || null,
            assunto: populada.chamado?.assuntoEspecifico || null,
            prioridade: populada.chamado?.nivelPrioridade || null,
            status: populada.chamado?.avanco || null,
            chatOrigem: 'grupo',
            grupoId: grupoDoc._id.toString(),
            timestamp: new Date().toISOString(),
            lida: false
          });
        }
      }
    } else {
      emitToRoom(`user:${destinatario}`, 'chat:mensagem_recebida', populada);
      emitToRoom(`user:${remetenteId}`, 'chat:mensagem_recebida', populada);

      emitToRoom(`user:${destinatario}`, 'notificacao:nova', {
        id: `chat-${populada._id}`,
        tipo: populada.chamado ? 'chamado_compartilhado' : 'mensagem_chat',
        titulo: populada.chamado ? 'Chamado compartilhado com você' : `Mensagem de ${nomeRemetente}`,
        mensagem: populada.chamado
          ? `${nomeRemetente} enviou o chamado #${populada.chamado.numeroProtocolo} para você`
          : `${populada.texto ? populada.texto.slice(0, 70) : '📎 Enviou um anexo'}`,
        autor: nomeRemetente,
        fotoAutor: fotoRemetente,
        chamadoId: populada.chamado?._id || null,
        numeroProtocolo: populada.chamado?.numeroProtocolo || null,
        nomeCliente: populada.chamado?.nomeCliente || null,
        assunto: populada.chamado?.assuntoEspecifico || null,
        prioridade: populada.chamado?.nivelPrioridade || null,
        status: populada.chamado?.avanco || null,
        remetenteId: remetenteId,
        chatOrigem: 'direto',
        timestamp: new Date().toISOString(),
        lida: false
      });
    }

    res.status(201).json(populada);
  } catch (error) {
    console.error("Erro ao enviar mensagem:", error);
    res.status(500).json({ message: "Erro ao enviar mensagem", error });
  }
};

/**
 * Marca mensagens de uma conversa como lidas (direto, geral ou grupo:<id>)
 */
export const marcarComoLidas = async (req, res) => {
  try {
    const { contatoId } = req.params;
    const usuarioId = req.usuario.id;

    if (contatoId === 'geral') {
      await MensagemChat.updateMany(
        { tipoCanal: 'geral', lidaPor: { $ne: usuarioId } },
        { $addToSet: { lidaPor: usuarioId } }
      );
    } else if (contatoId.startsWith('grupo:')) {
      const grupoId = contatoId.replace('grupo:', '');
      if (mongoose.Types.ObjectId.isValid(grupoId)) {
        await MensagemChat.updateMany(
          { tipoCanal: 'grupo', grupo: grupoId, lidaPor: { $ne: usuarioId } },
          { $addToSet: { lidaPor: usuarioId } }
        );
      }
    } else {
      await MensagemChat.updateMany(
        {
          tipoCanal: 'direto',
          remetente: contatoId,
          destinatario: usuarioId,
          lida: false
        },
        { $set: { lida: true } }
      );

      emitToRoom(`user:${contatoId}`, 'chat:mensagens_lidas', {
        leitorId: usuarioId,
        contatoId: contatoId
      });
    }

    res.json({ message: "Mensagens marcadas como lidas" });
  } catch (error) {
    console.error("Erro ao marcar mensagens como lidas:", error);
    res.status(500).json({ message: "Erro ao marcar como lidas", error });
  }
};
