# ABOUTME: Pydantic models for the forensics graph API.
# ABOUTME: Defines nodes, edges, graph responses, and analysis structures.

from pydantic import BaseModel, Field


class GraphNode(BaseModel):
    """A node in the address interaction graph."""

    id: str  # kaspa address
    label: str  # name if known, otherwise truncated address
    name: str | None = None  # known entity name from api.kaspa.org
    addr_type: str = "p2pk"  # "p2pk" (kaspa:q), "p2sh" (kaspa:p) or "covenant"
    balance: int | None = None  # sompi, fetched on demand
    tx_count: int = 0  # number of transactions involving this address in the graph
    is_center: bool = False  # True for the searched address
    patterns: list[str] = Field(default_factory=list)


class GraphEdge(BaseModel):
    """A directed edge representing fund flow between addresses."""

    id: str  # unique edge identifier
    source: str  # sender address
    target: str  # receiver address
    total_amount: int  # total sompi transferred across all txs
    tx_count: int  # number of transactions on this edge
    tx_ids: list[str]  # transaction IDs contributing to this edge
    is_change: bool = False  # likely change output (large amount back to sender)
    first_seen: int = 0  # earliest block_time across tx_ids
    last_seen: int = 0  # latest block_time across tx_ids
    tx_types: dict[str, int] = Field(default_factory=dict)  # {"kas": 3, "krc20:transfer": 2}


class TxFlow(BaseModel):
    """Net value moved between two participants in one transaction."""

    source: str
    target: str
    amount: int  # sompi
    estimated: bool = False  # several payers and payees: the chain does not say who paid whom


class CovenantAction(BaseModel):
    """What one transaction does to one covenant (KIP-20)."""

    covenant_id: str
    name: str | None = None  # token symbol from the KCC registry
    action: str  # "genesis", "transition" or "close"
    amount_in: int = 0  # sompi carried by spent covenant outputs
    amount_out: int = 0  # sompi carried by new covenant outputs


class TxSummary(BaseModel):
    """Compact transaction summary for the tx list panel."""

    tx_id: str
    block_time: int  # unix ms
    inputs: list[str]  # input addresses
    outputs: list[str]  # output addresses
    amounts: list[int]  # output amounts (parallel with outputs)
    tx_type: str = "kas"  # "kas", "krc20:mint", "covenant:transition", "kns:create", etc.
    net: int = 0  # balance change of the center address, in sompi
    flows: list[TxFlow] = Field(default_factory=list)
    covenants: list[CovenantAction] = Field(default_factory=list)


class CenterDelta(BaseModel):
    """Balance change for every accepted transaction, including hidden reveals."""

    tx_id: str
    block_time: int
    net: int


class CovenantSummary(BaseModel):
    """A covenant that the loaded transactions touch."""

    covenant_id: str
    name: str | None = None
    tx_count: int
    first_seen: int
    last_seen: int
    last_tx_id: str
    last_amount: int  # sompi held by its outputs in the last loaded transaction
    actions: dict[str, int]  # {"genesis": 1, "transition": 4}


class CovenantStateRef(BaseModel):
    tx_id: str
    index: int
    address: str
    amount: int


class CovenantStep(BaseModel):
    tx_id: str
    block_time: int
    action: str
    amount_in: int
    amount_out: int
    inputs: list[CovenantStateRef]
    outputs: list[CovenantStateRef]
    flows: list[TxFlow]
    other_covenants: list[str] = Field(default_factory=list)
    id_verified: bool | None = None  # genesis only: the ID was recomputed and matches


class CovenantLineage(BaseModel):
    """Part of a covenant's history, oldest first."""

    covenant_id: str
    name: str | None = None
    steps: list[CovenantStep]
    older: list[str] = Field(default_factory=list)  # parent transactions not loaded yet
    unspent: list[str] = Field(default_factory=list)  # "tx:index" states with no spender
    unresolved: list[str] = Field(default_factory=list)  # "tx:index" states not decided
    missing: list[str] = Field(default_factory=list)  # parents the provider did not return


class TransactionCovenants(BaseModel):
    tx_id: str
    block_time: int
    covenants: list[CovenantAction]


class AddressGraph(BaseModel):
    """The full graph response for an address lookup."""

    center: str  # the queried address
    nodes: list[GraphNode]
    edges: list[GraphEdge]
    transactions: list[TxSummary]
    tx_total: int  # total transactions for the center address
    tx_loaded: int = 0  # how many transactions were actually fetched
    krc20_tokens: list[str] = Field(default_factory=list)  # unique KRC20 tickers from oplist
    covenants: list[CovenantSummary] = Field(default_factory=list)
    center_deltas: list[CenterDelta] = Field(default_factory=list)


class AddressInfo(BaseModel):
    """Basic address information."""

    address: str
    balance: int  # sompi
    tx_count: int


class TokenHolding(BaseModel):
    tick: str
    balance: str
    decimals: int


class DomainHolding(BaseModel):
    name: str
    status: str  # "default" or "listed"


class UnspentPayment(BaseModel):
    """A payment whose value is still at the address, read from our node. The payer is not known."""

    tx_id: str
    time: int  # unix ms, estimated from the DAA score
    amount: int  # sompi


class AddressDetails(BaseModel):
    """Full address details for the inspect panel."""

    address: str
    balance: int  # sompi
    tx_count: int | None  # None when only our node answered
    first_tx_time: int | None = None  # unix ms
    last_tx_time: int | None = None  # unix ms
    primary_domain: str | None = None  # KNS primary .kas name
    domains_incomplete: bool = False
    domains: list[DomainHolding] = Field(default_factory=list)
    tokens: list[TokenHolding] = Field(default_factory=list)
    tokens_incomplete: bool = False


class PricePoint(BaseModel):
    timestamp: int  # unix ms
    price_usd: float
