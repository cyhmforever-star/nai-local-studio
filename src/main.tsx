import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'
import './styles/topbar.css'
import './styles/parameters.css'
import './styles/canvas.css'
import './styles/prompts.css'
import './styles/library.css'
import './styles/queue.css'
import './styles/gallery.css'
import './styles/settings.css'
import './styles/spend.css'
import './styles/billing.css'
import './styles/base-image.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
