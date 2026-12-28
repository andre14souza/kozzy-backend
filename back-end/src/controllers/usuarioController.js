import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Usuario } from "../models/Usuario.js";
import Area from "../models/Area.js";
import { getFileInfo } from "../middleware/upload.js";

// Helper: Limpa caminhos de fotos de perfil para o formato padrão /uploads/nome
// Mantém URLs remotas do Cloudinary (http/https) intactas.
const limparCaminho = (caminho) => {
  if (!caminho || typeof caminho !== "string") return "";
  if (caminho.startsWith("http")) return caminho;
  const nomeArquivo = caminho.split(/[\\/]/).pop();
  return `/uploads/${nomeArquivo}`;
};

export const criarUsuario = async (req, res) => {
  try {
    const totalUsuarios = await Usuario.countDocuments();
    if (totalUsuarios > 0) {
      if (!req.usuario || req.usuario.perfilAcesso !== 'supervisor') {
        return res.status(403).json({ message: "Apenas supervisores autenticados podem cadastrar novos usuários." });
      }
    }

    const { nomeCompleto, email, senha, perfilAcesso, fotoPerfil, avatar } = req.body;

    const existe = await Usuario.findOne({ email });
    if (existe) return res.status(400).json({ message: "Email já cadastrado." });

    const hash = await bcrypt.hash(senha, 10);

    const foto = req.file ? getFileInfo(req.file).url : limparCaminho(fotoPerfil || avatar);

    // 1. Cria o Usuário
    const novoUsuario = new Usuario({
      nomeCompleto,
      email,
      senha: hash,
      perfilAcesso,
      fotoPerfil: foto
    });

    const usuarioSalvo = await novoUsuario.save();

    // 2. AUTOMATIZAÇÃO DA ÁREA
    // Se o perfil NÃO for 'supervisor' nem 'atendente', assumimos que o perfil É o nome da área (ex: 'Logistica')
    if (perfilAcesso !== 'supervisor' && perfilAcesso !== 'atendente') {

      // --- MAPA DE CORREÇÃO ---
      // Chave (minúsculo) : Valor Correto no Banco (Chamados)
      const mapaDeAreas = {
        'logistica': 'Logistica',
        'logística': 'Logistica',
        'ti': 'T.I',
        't.i': 'T.I',
        't.i.': 'T.I',
        'financeiro': 'Financeiro',
        'comercial': 'Comercial',
        'compras': 'Compras',
        'compra': 'Compras',
        'contas a pagar': 'Contas a Pagar',
        'contas a receber': 'Contas a Receber',
        'rh': 'RH'
      };

      // Tenta achar no mapa usando minúsculo. Se não achar, usa o original capitalizado.
      const termoBusca = perfilAcesso.toLowerCase().trim();

      let nomeAreaCorreto = mapaDeAreas[termoBusca];

      // Fallback: Se não estiver no mapa, tenta apenas capitalizar a primeira letra
      if (!nomeAreaCorreto) {
        nomeAreaCorreto = perfilAcesso.charAt(0).toUpperCase() + perfilAcesso.slice(1);
      }

      const novaArea = new Area({
        usuarioId: usuarioSalvo._id,
        areas: [nomeAreaCorreto]
      });

      await novaArea.save();
      console.log(`✅ Usuário criado: ${nomeCompleto}. Área vinculada: ${nomeAreaCorreto}`);
    }

    res.status(201).json({ message: "Usuário criado com sucesso!", usuario: usuarioSalvo });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Erro ao criar usuário", error });
  }
};

const mapearAreaPorPerfil = (perfilAcesso) => {
  if (!perfilAcesso || perfilAcesso === 'supervisor' || perfilAcesso === 'atendente') return null;
  const mapaDeAreas = {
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
  const termoBusca = perfilAcesso.toLowerCase().trim();
  return mapaDeAreas[termoBusca] || (perfilAcesso.charAt(0).toUpperCase() + perfilAcesso.slice(1));
};

export const listarUsuarios = async (req, res) => {
  try {
    const [usuarios, todasAreas] = await Promise.all([
      Usuario.find().select("-senha").sort({ nomeCompleto: 1 }),
      Area.find()
    ]);

    const areasMap = new Map();
    for (const a of todasAreas) {
      areasMap.set(String(a.usuarioId), a.areas || []);
    }

    const resultado = usuarios.map(u => ({
      ...u.toObject(),
      areas: areasMap.get(String(u._id)) || []
    }));

    res.json(resultado);
  } catch (error) {
    res.status(500).json({ message: "Erro ao listar usuários", error });
  }
};

export const listarAtendentes = async (req, res) => {
  try {
    const atendentes = await Usuario.find({
      perfilAcesso: { $in: ["atendente", "supervisor"] }
    }).select("_id nomeCompleto");
    res.json(atendentes);
  } catch (error) {
    res.status(500).json({ message: "Erro ao listar atendentes", error });
  }
};

export const buscarUsuario = async (req, res) => {
  try {
    const usuario = await Usuario.findById(req.params.id).select("-senha");
    if (!usuario) return res.status(404).json({ message: "Usuário não encontrado." });
    res.json(usuario);
  } catch (error) {
    res.status(500).json({ message: "Erro ao buscar usuário", error });
  }
};

export const atualizarUsuario = async (req, res) => {
  try {
    if (req.usuario.perfilAcesso !== 'supervisor' && req.usuario.id !== req.params.id) {
      return res.status(403).json({ message: "Acesso negado. Apenas supervisores podem editar outros usuários." });
    }

    const { nomeCompleto, email, perfilAcesso, fotoPerfil, avatar, areas } = req.body;

    const updateData = {};
    if (nomeCompleto !== undefined && nomeCompleto.trim()) updateData.nomeCompleto = nomeCompleto.trim();
    if (email !== undefined && email.trim()) {
      const existeOutro = await Usuario.findOne({ email: email.trim(), _id: { $ne: req.params.id } });
      if (existeOutro) {
        return res.status(400).json({ message: "Este e-mail já está em uso por outro usuário." });
      }
      updateData.email = email.trim();
    }
    // Apenas supervisores podem alterar o perfil de acesso (previne escalação de privilégio)
    if (perfilAcesso !== undefined && req.usuario.perfilAcesso === 'supervisor') {
      updateData.perfilAcesso = perfilAcesso;
    }

    const foto = req.file ? getFileInfo(req.file).url : (fotoPerfil !== undefined || avatar !== undefined ? limparCaminho(fotoPerfil || avatar) : undefined);
    if (foto !== undefined) {
      updateData.fotoPerfil = foto;
    }

    const usuario = await Usuario.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true }
    ).select("-senha");

    if (!usuario) return res.status(404).json({ message: "Usuário não encontrado." });

    // Sincroniza área vinculada se supervisor alterou o perfil ou áreas
    let areasFinais = [];
    if (req.usuario.perfilAcesso === 'supervisor') {
      if (Array.isArray(areas)) {
        areasFinais = areas;
        await Area.findOneAndUpdate(
          { usuarioId: usuario._id },
          { usuarioId: usuario._id, areas: areasFinais },
          { upsert: true, new: true }
        );
      } else if (perfilAcesso !== undefined) {
        const areaMapeada = mapearAreaPorPerfil(perfilAcesso);
        if (areaMapeada) {
          await Area.findOneAndUpdate(
            { usuarioId: usuario._id },
            { usuarioId: usuario._id, areas: [areaMapeada] },
            { upsert: true, new: true }
          );
          areasFinais = [areaMapeada];
        } else {
          await Area.findOneAndDelete({ usuarioId: usuario._id });
        }
      }
    } else {
      const areaDoc = await Area.findOne({ usuarioId: usuario._id });
      areasFinais = areaDoc?.areas || [];
    }

    res.json({
      message: "Usuário atualizado com sucesso",
      usuario: { ...usuario.toObject(), areas: areasFinais }
    });
  } catch (error) {
    res.status(500).json({ message: "Erro ao atualizar usuário", error });
  }
};

export const atualizarPerfil = async (req, res) => {
  try {
    const {
      nomeCompleto,
      nome,
      email,
      senha,
      senhaAntiga,
      preferenciaTema,
      fotoPerfil,
      avatar,
      telefone,
      cargo,
      departamento,
      biografia,
      notificacoesEmail,
      notificacoesSons,
      statusPresenca
    } = req.body;

    const usuarioExistente = await Usuario.findById(req.usuario.id);
    if (!usuarioExistente) return res.status(404).json({ message: "Usuário não encontrado." });

    const updateData = {};

    // Suporta tanto nomeCompleto quanto nome
    if (nomeCompleto !== undefined) updateData.nomeCompleto = nomeCompleto;
    if (nome !== undefined) updateData.nomeCompleto = nome;
    if (email !== undefined) updateData.email = email;
    if (preferenciaTema !== undefined) updateData.preferenciaTema = preferenciaTema;
    if (telefone !== undefined) updateData.telefone = telefone;
    if (cargo !== undefined) updateData.cargo = cargo;
    if (departamento !== undefined) updateData.departamento = departamento;
    if (biografia !== undefined) updateData.biografia = biografia;
    if (notificacoesEmail !== undefined) updateData.notificacoesEmail = notificacoesEmail === true || notificacoesEmail === 'true';
    if (notificacoesSons !== undefined) updateData.notificacoesSons = notificacoesSons === true || notificacoesSons === 'true';
    if (statusPresenca !== undefined) updateData.statusPresenca = statusPresenca;

    // Se informou nova senha
    if (senha && senha.trim() !== '') {
      if (!senhaAntiga) {
        return res.status(400).json({ message: "A senha atual é obrigatória para definir uma nova senha." });
      }
      const senhaCorreta = await bcrypt.compare(senhaAntiga, usuarioExistente.senha);
      if (!senhaCorreta) {
        return res.status(400).json({ message: "A senha atual informada está incorreta." });
      }
      updateData.senha = await bcrypt.hash(senha, 10);
    }

    const foto = req.file ? getFileInfo(req.file).url : (fotoPerfil !== undefined || avatar !== undefined ? limparCaminho(fotoPerfil || avatar) : undefined);
    if (foto !== undefined) {
      updateData.fotoPerfil = foto;
    }

    const usuarioAtualizado = await Usuario.findByIdAndUpdate(
      req.usuario.id,
      updateData,
      { new: true }
    ).select("-senha");

    // Buscar áreas vinculadas
    const areaVinculada = await Area.findOne({ usuarioId: usuarioAtualizado._id });
    const listaAreas = areaVinculada ? areaVinculada.areas : [];

    const usuarioRetorno = usuarioAtualizado.toObject();
    usuarioRetorno.areas = listaAreas;
    usuarioRetorno.id = usuarioAtualizado._id;

    res.json({
      message: "Perfil atualizado com sucesso",
      usuario: usuarioRetorno
    });
  } catch (error) {
    console.error("Erro ao atualizar perfil:", error);
    res.status(500).json({ message: "Erro ao atualizar perfil", error });
  }
};

export const deletarUsuario = async (req, res) => {
  try {
    if (req.usuario?.perfilAcesso !== 'supervisor') {
      return res.status(403).json({ message: "Acesso negado. Apenas supervisores podem excluir usuários." });
    }
    if (req.usuario.id === req.params.id) {
      return res.status(400).json({ message: "Você não pode excluir a sua própria conta." });
    }

    const usuario = await Usuario.findByIdAndDelete(req.params.id);
    if (!usuario) return res.status(404).json({ message: "Usuário não encontrado." });
    
    // Remove também o registro de área vinculada
    await Area.findOneAndDelete({ usuarioId: req.params.id });

    res.json({ message: "Usuário deletado com sucesso" });
  } catch (error) {
    res.status(500).json({ message: "Erro ao deletar usuário", error });
  }
};

export const login = async (req, res) => {
  try {
    const { email, senha } = req.body;
    const usuario = await Usuario.findOne({ email });
    if (!usuario) return res.status(400).json({ message: "Usuário não encontrado." });

    const senhaCorreta = await bcrypt.compare(senha, usuario.senha);
    if (!senhaCorreta) return res.status(400).json({ message: "Senha incorreta." });

    // 2. BUSCAR AS ÁREAS DO USUÁRIO
    const areaVinculada = await Area.findOne({ usuarioId: usuario._id });
    const listaAreas = areaVinculada ? areaVinculada.areas : [];

    const token = jwt.sign(
      { id: usuario._id, perfilAcesso: usuario.perfilAcesso },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({
      message: "Login realizado com sucesso!",
      token: token,
      usuario: {
        id: usuario._id,
        nomeCompleto: usuario.nomeCompleto,
        email: usuario.email,
        perfilAcesso: usuario.perfilAcesso,
        fotoPerfil: usuario.fotoPerfil || "",
        telefone: usuario.telefone || "",
        cargo: usuario.cargo || "",
        departamento: usuario.departamento || "",
        biografia: usuario.biografia || "",
        notificacoesEmail: usuario.notificacoesEmail ?? true,
        notificacoesSons: usuario.notificacoesSons ?? true,
        preferenciaTema: usuario.preferenciaTema || "light",
        statusPresenca: usuario.statusPresenca || "online",
        areas: listaAreas
      },
    });
  } catch (error) {
    res.status(500).json({ message: "Erro no login", error });
  }
};

export const logout = async (req, res) => {
  try {
    res.clearCookie("token");
    res.json({ message: "Logout realizado com sucesso." });
  } catch (error) {
    res.status(500).json({ message: "Erro no logout", error });
  }
};

export const redefinirSenhaUsuario = async (req, res) => {
  try {
    if (req.usuario?.perfilAcesso !== 'supervisor') {
      return res.status(403).json({ message: "Acesso negado. Apenas supervisores podem redefinir senhas." });
    }
    const { novaSenha } = req.body;
    if (!novaSenha || novaSenha.trim().length < 6) {
      return res.status(400).json({ message: "A nova senha deve ter no mínimo 6 caracteres." });
    }

    const hash = await bcrypt.hash(novaSenha.trim(), 10);
    const usuario = await Usuario.findByIdAndUpdate(
      req.params.id,
      { senha: hash },
      { new: true }
    ).select("-senha");

    if (!usuario) return res.status(404).json({ message: "Usuário não encontrado." });

    res.json({ message: `Senha de ${usuario.nomeCompleto} redefinida com sucesso!` });
  } catch (error) {
    console.error("Erro ao redefinir senha:", error);
    res.status(500).json({ message: "Erro ao redefinir senha", error });
  }
};

export const uploadFotoPerfil = async (req, res) => {
  try {
    const { id } = req.params;
    const targetId = id || req.usuario?.id;

    if (!targetId) {
      return res.status(400).json({ message: "ID do usuário não fornecido." });
    }

    // Segurança: apenas o próprio usuário ou um supervisor pode alterar a foto de perfil
    if (req.usuario?.perfilAcesso !== 'supervisor' && req.usuario?.id?.toString() !== targetId.toString()) {
      return res.status(403).json({ message: "Acesso negado. Você só pode alterar sua própria foto de perfil." });
    }

    let foto = "";
    if (req.file) {
      foto = getFileInfo(req.file).url;
    } else if (req.body.foto || req.body.fotoPerfil || req.body.avatar) {
      foto = limparCaminho(req.body.foto || req.body.fotoPerfil || req.body.avatar);
    } else {
      return res.status(400).json({ message: "Nenhuma foto de perfil enviada." });
    }

    const usuarioAtualizado = await Usuario.findByIdAndUpdate(
      targetId,
      { fotoPerfil: foto },
      { new: true }
    ).select("-senha");

    if (!usuarioAtualizado) {
      return res.status(404).json({ message: "Usuário não encontrado." });
    }

    res.json({
      message: "Foto de perfil atualizada com sucesso!",
      usuario: {
        ...usuarioAtualizado.toObject(),
        id: usuarioAtualizado._id
      }
    });
  } catch (error) {
    console.error("Erro ao atualizar foto de perfil:", error);
    res.status(500).json({ message: "Erro ao atualizar foto de perfil", error });
  }
};

