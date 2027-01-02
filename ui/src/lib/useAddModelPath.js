import { useModelChosen } from '../contexts/ModelChosenContext.jsx'

export const MODEL_SETTINGS = '/settings/categorising'

// Where "Add a model" leads: to the first choice while it has not been made.
export const useAddModelPath = () => (useModelChosen().chosen === false ? '/welcome/ai' : MODEL_SETTINGS)
