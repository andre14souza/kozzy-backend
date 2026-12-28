import mongoose from "mongoose";

const GrupoChatSchema = new mongoose.Schema({
  nome: {
    type: String,
    required: true,
    trim: true,
    maxlength: 60
  },
  descricao: {
    type: String,
    default: "",
    trim: true,
    maxlength: 200
  },
  icone: {
    type: String,
    default: "💬"
  },
  cor: {
    type: String,
    default: "#3b82f6"
  },
  departamento: {
    type: String,
    default: ""
  },
  criadoPor: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Usuario",
    required: true
  },
  membros: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: "Usuario"
  }],
  admins: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: "Usuario"
  }],
  ativo: {
    type: Boolean,
    default: true
  }
}, { timestamps: true });

export default mongoose.model("GrupoChat", GrupoChatSchema);
