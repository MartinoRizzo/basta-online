
import { conectarFirebase } from "./firebase.js";

const estado = document.getElementById("estado");

conectarFirebase()
  .then(user => {
    estado.textContent = "¡Conexión exitosa! UID: " + user.uid;
    estado.style.color = "green";
  })
  .catch(error => {
    estado.textContent = "Error: " + error.message;
    estado.style.color = "red";
  });
